import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * A rename reaches the other connected clients as `session.renamed`, so their lists
 * show the new name without a reload. The one that asked gets it once, as its reply.
 */

const renameSession = vi.fn();

vi.mock('../src/server/sessions/manager.js', () => ({
  sessionManager: { renameSession },
}));

vi.mock('../src/server/db/queries.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/db/queries.js')>()),
  getSession: vi.fn(() => ({ role: null })),
}));

const { connections } = await import('../src/server/websocket/connections.js');
const { handleSessionRename } = await import('../src/server/websocket/handlers/sessions.js');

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

const rename = (from: ReturnType<typeof connect>) =>
  handleSessionRename(from.conn as never, { type: 'session.rename', id: 'm1', payload: { sessionId: 's1', name: 'new name' } });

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

  it('tells the others nothing when the rename fails', () => {
    const renamer = connect('c1');
    const other = connect('c2');
    renameSession.mockReturnValue(false);

    rename(renamer);

    expect(renamer.sent.map((m) => m.type)).toEqual(['session.error']);
    expect(other.sent).toEqual([]);
  });
});
