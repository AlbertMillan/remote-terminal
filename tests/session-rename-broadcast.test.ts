import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * A rename reaches the other connected clients as `session.renamed`, so their lists
 * show the new name without a reload. The one that asked gets it once, as its reply.
 */

const renameSession = vi.fn();
const verifyTailscaleConnection = vi.fn();

vi.mock('../src/server/auth/tailscale.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/auth/tailscale.js')>()),
  verifyTailscaleConnection,
}));

vi.mock('../src/server/sessions/manager.js', () => ({
  sessionManager: { renameSession },
}));

vi.mock('../src/server/db/queries.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/db/queries.js')>()),
  getSession: vi.fn(() => ({ role: null })),
}));

const { connections } = await import('../src/server/websocket/connections.js');
const { handleSessionRename } = await import('../src/server/websocket/handlers/sessions.js');
const { handleConnection } = await import('../src/server/websocket/handler.js');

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

const rename = (from: ReturnType<typeof connect>, name: unknown = 'new name') =>
  handleSessionRename(from.conn as never, { type: 'session.rename', id: 'm1', payload: { sessionId: 's1', name } });

const payload = { sessionId: 's1', name: 'new name' };

beforeEach(() => {
  connections.clear();
  renameSession.mockReset();
  renameSession.mockReturnValue(true);
});

describe('session.rename', () => {
  it('sends the new name to every other client, attached to the session or not', () => {
    const renamer = connect('c1');
    const others = [connect('c2'), connect('c3')];
    others[0].conn.attachedSession = 's1';

    rename(renamer);

    for (const other of others) {
      expect(other.sent).toEqual([{ type: 'session.renamed', payload }]);
    }
  });

  it('answers the client that renamed once, with its request id', () => {
    const renamer = connect('c1');
    connect('c2');

    rename(renamer);

    expect(renamer.sent).toEqual([{ type: 'session.renamed', payload, id: 'm1' }]);
  });

  it('skips a client whose socket is not open', () => {
    const renamer = connect('c1');
    const closed = connect('c2', 3);

    rename(renamer);

    expect(closed.sent).toEqual([]);
  });

  it('stores and sends the name trimmed and capped', () => {
    const renamer = connect('c1');
    const other = connect('c2');
    const name = 'x'.repeat(100);

    rename(renamer, `  ${name}yz  `);

    expect(renameSession).toHaveBeenCalledWith('s1', name);
    expect(renamer.sent[0].payload).toEqual({ sessionId: 's1', name });
    expect(other.sent[0].payload).toEqual({ sessionId: 's1', name });
  });

  it.each(['   ', 42, ['a']])('refuses the name %j', (name) => {
    const renamer = connect('c1');
    const other = connect('c2');

    rename(renamer, name);

    expect(renameSession).not.toHaveBeenCalled();
    expect(renamer.sent.map((m) => m.type)).toEqual(['session.error']);
    expect(other.sent).toEqual([]);
  });

  it('sends nothing to a caller the connection check refused', async () => {
    verifyTailscaleConnection.mockResolvedValue(null);
    const sent: { type: string }[] = [];
    const ws = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: vi.fn(), on: vi.fn() };
    const renamer = connect('c1');

    await handleConnection(ws as never, { raw: { headers: {}, socket: { remoteAddress: '100.64.0.9' } }, url: '/ws' } as never);
    rename(renamer);

    expect(ws.close).toHaveBeenCalledWith(4001, 'Unauthorized');
    expect([...connections.keys()]).toEqual(['c1']);
    expect(sent.map((m) => m.type)).toEqual(['auth.failure']);
  });

  it('tells the others nothing when the rename fails', () => {
    const renamer = connect('c1');
    const other = connect('c2');
    renameSession.mockReturnValue(false);

    rename(renamer);

    expect(renamer.sent.map((m) => m.type)).toEqual(['session.error']);
    expect(other.sent).toEqual([]);
  });
});
