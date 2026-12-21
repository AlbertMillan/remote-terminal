import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * A New Session reaches the other connected clients as `session.added`, so their
 * lists show it without a reload. The one that asked gets `session.created` only.
 */

const createSession = vi.fn();

vi.mock('../src/server/sessions/manager.js', () => ({
  sessionManager: {
    createSession,
    onExit: vi.fn(() => () => {}),
    onData: vi.fn(() => () => {}),
    addClient: vi.fn(),
    removeClient: vi.fn(),
  },
}));

vi.mock('../src/server/db/queries.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/db/queries.js')>()),
  getSession: vi.fn(() => ({ categoryId: 'cat-1', sortOrder: 3, claudeSessionId: null })),
}));

const { connections } = await import('../src/server/websocket/connections.js');
const { handleSessionCreate } = await import('../src/server/websocket/handlers/sessions.js');

function connect(id: string, readyState = 1) {
  const sent: { type: string; payload: Record<string, unknown>; id?: string }[] = [];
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

const create = (from: ReturnType<typeof connect>) =>
  handleSessionCreate(from.conn as never, { type: 'session.create', id: 'm1', payload: { name: 'work' } });

beforeEach(() => {
  connections.clear();
  createSession.mockReset();
  createSession.mockResolvedValue({
    id: 's1',
    name: 'work',
    shell: 'pwsh',
    cwd: 'C:/x',
    createdAt: new Date(),
    lastAccessedAt: new Date(),
    status: 'running',
    cols: 80,
    rows: 24,
  });
});

describe('session.create', () => {
  it('sends the new session to every other client as session.added, without attaching them', async () => {
    const creator = connect('c1');
    const others = [connect('c2'), connect('c3')];

    await create(creator);

    const created = creator.sent.find((m) => m.type === 'session.created')!;
    expect(created.payload.session).toMatchObject({ id: 's1', categoryId: 'cat-1', sortOrder: 3 });
    for (const other of others) {
      expect(other.sent).toEqual([{ type: 'session.added', payload: created.payload }]);
      expect(other.conn.attachedSession).toBeNull();
    }
  });

  it('does not send session.added to the client that created it', async () => {
    const creator = connect('c1');

    await create(creator);

    expect(creator.sent.map((m) => m.type)).toEqual(['session.created']);
    expect(creator.conn.attachedSession).toBe('s1');
  });

  it('skips a client whose socket is not open', async () => {
    const creator = connect('c1');
    const closed = connect('c2', 3);

    await create(creator);

    expect(closed.sent).toEqual([]);
  });

  it('tells the others nothing when the create fails', async () => {
    const creator = connect('c1');
    const other = connect('c2');
    createSession.mockRejectedValue(new Error('Too many sessions'));

    await create(creator);

    expect(creator.sent.map((m) => m.type)).toEqual(['session.error']);
    expect(other.sent).toEqual([]);
  });
});
