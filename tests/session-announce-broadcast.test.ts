import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * A fork, a history open and a revive reach the other connected clients, so their lists
 * gain or refresh the row without a reload. The one that asked gets only its reply.
 */

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  shell: 'cmd.exe',
  cwd: 'C:\\p',
  createdAt: '2026-12-22T10:00:00.000Z',
  lastAccessedAt: '2026-12-22T10:00:00.000Z',
  status: 'active',
  cols: 80,
  rows: 24,
  account: 'personal',
  ...extra,
});

const manager = {
  getSession: vi.fn(() => ({ cols: 80, rows: 24 })),
  forkSession: vi.fn(),
  openClaudeSession: vi.fn(),
  reviveChecked: vi.fn(),
  getSessionList: vi.fn(() => [row('old', { attachable: true })]),
  addClient: vi.fn(),
  removeClient: vi.fn(),
  onData: vi.fn(() => () => {}),
  onExit: vi.fn(() => () => {}),
  withScrollback: vi.fn(),
};
vi.mock('../src/server/sessions/manager.js', () => ({ sessionManager: manager }));
vi.mock('../src/server/db/queries.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/db/queries.js')>()),
  getSession: vi.fn(() => ({ categoryId: 'cat', sortOrder: 3, access: 'read', claudeSessionId: null })),
}));

const { connections } = await import('../src/server/websocket/connections.js');
const { handleSessionFork, handleSessionOpen, handleSessionRevive } = await import(
  '../src/server/websocket/handlers/sessions.js'
);

type Sent = { type: string; id?: string; payload: { session: Record<string, unknown> } };

function connect(id: string, readyState = 1) {
  const sent: Sent[] = [];
  const conn = {
    id,
    ws: { readyState, send: (raw: string) => sent.push(JSON.parse(raw)) },
    identity: null,
    attachedSession: null as string | null,
    dataUnsubscribe: null,
    exitUnsubscribe: null,
  };
  connections.set(id, conn as never);
  return { conn, sent };
}

const CASES = [
  {
    name: 'session.fork',
    run: (conn: never) => handleSessionFork(conn, { type: 'session.fork', id: 'm1', payload: { sessionId: 'src' } }),
    mock: manager.forkSession,
    id: 'new',
    reply: 'session.forked',
    announced: 'session.added',
    isFork: true,
  },
  ...(['resume', 'fork'] as const).map((mode) => ({
    name: `session.open (${mode})`,
    run: (conn: never) =>
      handleSessionOpen(conn, {
        type: 'session.open',
        id: 'm1',
        payload: { claudeSessionId: '00000000-0000-0000-0000-000000000000', cwd: 'C:\\p', mode },
      }),
    mock: manager.openClaudeSession,
    id: 'new',
    reply: 'session.created',
    announced: 'session.added',
    isFork: mode === 'fork',
  })),
  {
    name: 'session.revive',
    run: async (conn: never) => handleSessionRevive(conn, { type: 'session.revive', id: 'm1', payload: { sessionId: 'old' } }),
    mock: manager.reviveChecked,
    id: 'old',
    reply: 'session.created',
    announced: 'session.updated',
    isFork: false,
  },
];

beforeEach(() => {
  connections.clear();
  manager.forkSession.mockReset().mockResolvedValue(row('new'));
  manager.openClaudeSession.mockReset().mockResolvedValue(row('new'));
  manager.reviveChecked.mockReset().mockReturnValue(row('old'));
});

describe.each(CASES)('$name', ({ run, mock, id, reply, announced, isFork }) => {
  it('announces the row to the other open clients, and only replies to the requester', async () => {
    const me = connect('c1');
    const others = [connect('c2'), connect('c3')];
    const closed = connect('c4', 3);

    await run(me.conn as never);

    expect(me.sent.map((m) => [m.type, m.id])).toEqual([[reply, 'm1']]);
    for (const other of others) {
      expect(other.sent.map((m) => m.type)).toEqual([announced]);
      expect(other.sent[0].payload.session).toMatchObject({ id, attachable: true, isFork });
      expect(other.conn.attachedSession).toBeNull();
    }
    expect(closed.sent).toEqual([]);
    expect(me.conn.attachedSession).toBe(id);
  });

  it('tells the others nothing when it fails', async () => {
    const me = connect('c1');
    const other = connect('c2');
    mock.mockImplementation(() => {
      throw new Error('nope');
    });

    await run(me.conn as never);

    expect(me.sent.map((m) => m.type)).toEqual(['session.error']);
    expect(other.sent).toEqual([]);
  });
});

describe('a connection that changed while the session was made', () => {
  const during = (mock: typeof manager.reviveChecked, id: string, what: () => void) =>
    mock.mockImplementation(async () => {
      what();
      return row(id);
    });

  it.each(CASES)('$name: one that closed is never attached, or its listeners stay for good', async ({ run, mock, id }) => {
    const me = connect('c1');
    during(mock, id, () => void (me.conn.ws.readyState = 3));
    manager.addClient.mockClear();
    manager.onData.mockClear();
    await run(me.conn as never);
    expect(me.conn.attachedSession).toBeNull();
    expect(manager.addClient).not.toHaveBeenCalled();
    expect(manager.onData).not.toHaveBeenCalled();
  });

  const revive = CASES[CASES.length - 1];

  it('a revive leaves its user in the session they opened meanwhile, and refreshes the row', async () => {
    const me = connect('c1');
    me.conn.attachedSession = 'first';
    during(revive.mock, 'old', () => void (me.conn.attachedSession = 'second'));
    await revive.run(me.conn as never);
    expect(me.conn.attachedSession).toBe('second');
    expect(me.sent.map((m) => [m.type, m.id])).toEqual([['session.updated', 'm1']]);
    expect(me.sent[0].payload.session).toMatchObject({ id: 'old', attachable: true });
  });

  it('a revive takes its user from the session they were in, as before', async () => {
    const me = connect('c1');
    me.conn.attachedSession = 'first';
    await revive.run(me.conn as never);
    expect(me.conn.attachedSession).toBe('old');
    expect(me.sent.map((m) => m.type)).toEqual(['session.created']);
  });
});
