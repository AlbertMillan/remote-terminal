package com.clauderemote.app.sessions

import com.clauderemote.app.data.SessionMemory
import com.clauderemote.app.net.Connection
import com.clauderemote.app.protocol.CategoryCreatePayload
import com.clauderemote.app.protocol.CategoryIdPayload
import com.clauderemote.app.protocol.CategoryRenamePayload
import com.clauderemote.app.protocol.CategoryTogglePayload
import com.clauderemote.app.protocol.ClientType
import com.clauderemote.app.protocol.Envelope
import com.clauderemote.app.protocol.ExitPayload
import com.clauderemote.app.protocol.MessagePayload
import com.clauderemote.app.protocol.Protocol
import com.clauderemote.app.protocol.ServerType
import com.clauderemote.app.protocol.SessionAttachedPayload
import com.clauderemote.app.protocol.SessionCreatePayload
import com.clauderemote.app.protocol.SessionErrorPayload
import com.clauderemote.app.protocol.SessionIdPayload
import com.clauderemote.app.protocol.SessionInfo
import com.clauderemote.app.protocol.SessionMovePayload
import com.clauderemote.app.protocol.SessionOpenPayload
import com.clauderemote.app.protocol.SessionPayload
import com.clauderemote.app.protocol.SessionRenamePayload
import com.clauderemote.app.protocol.SessionRevivePayload
import com.clauderemote.app.protocol.TerminalDataPayload
import com.clauderemote.app.protocol.TerminalResizePayload
import com.clauderemote.app.terminal.RemoteTerminalSession
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Sessions and the one open terminal, kept in step with the server over [connection].
 * Main thread only: every message arrives there (see [Connection]), and the terminal
 * emulator it feeds is drawn there.
 *
 * Re-attach is the recovery path: whenever the socket comes back (a server restart, the
 * phone waking up, a new network) the list is re-read and the open session re-attached,
 * which replaces the terminal with the server's scrollback, so nothing missed while away
 * is lost or doubled.
 */
class SessionStore(
    private val connection: Connection,
    private val settings: SessionMemory,
    private val scope: CoroutineScope,
) : RemoteTerminalSession.Sink {

    data class Open(val session: SessionInfo, val terminal: RemoteTerminalSession)

    private val _state = MutableStateFlow(SessionsState())
    val state: StateFlow<SessionsState> = _state.asStateFlow()

    private val _open = MutableStateFlow<Open?>(null)
    val open: StateFlow<Open?> = _open.asStateFlow()

    /** The session an attach/create/revive is in flight for, to show progress on its row. */
    private val _pending = MutableStateFlow<String?>(null)
    val pending: StateFlow<String?> = _pending.asStateFlow()

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val messages: SharedFlow<String> = _messages.asSharedFlow()

    /** Set by the terminal view: redraw. */
    var onScreenUpdated: (() -> Unit)? = null
    var onClipboard: ((String) -> Unit)? = null

    /** The grid the terminal view has room for; new terminals start at this size. */
    private var columns = 80
    private var rows = 24

    init {
        connection.addListener(::handle)
        scope.launch {
            connection.state.collect { if (it is Connection.State.Connected) onConnected() }
        }
    }

    /** The open session while its re-attach after a reconnect is in flight. */
    private var reattaching: String? = null

    /** Another viewer resized the open session: re-attach on the next use here ([ViewerResync]). */
    private val viewerResync = ViewerResync()

    /** The id of the request [pending] stands for: only its `session.error` is that failure. */
    private var pendingRequest: String? = null

    /** The session being re-attached because another viewer revived it: that attach takes no size. */
    private var quietAttach: String? = null

    /** Whether `session.list` has answered since the last connect (rows before it are stale). */
    private var listFresh = false

    /** The open session's re-attach was refused before the fresh list came: settle it then. */
    private var settleWhenListed: String? = null

    /** The session [settleStale] re-attached once more on this socket: once, or a refusal loops. */
    private var settleRetried: String? = null

    private fun onConnected() {
        listFresh = false
        settleWhenListed = null
        settleRetried = null
        // The re-attach below replays the screen anyway.
        viewerResync.reset()
        connection.send(ClientType.SESSION_LIST)
        connection.send(ClientType.CATEGORY_LIST)
        val openId = _open.value?.session?.id
        // A held share's session comes first: attaching another would drop the share.
        val reattach = pendingPaste?.first ?: openId ?: settings.lastSessionId
        if (reattach != null) attach(reattach, force = true)
        // Also while another session is attached: the open one takes no keys meanwhile.
        reattaching = openId
    }

    /**
     * The open session could not be re-attached: after a server restart it is parked, not
     * in memory. Stop its terminal (keys would only draw "Not attached" errors) and show
     * the server's row, whose `revivable` offers Revive, as the web client does. Never
     * revived automatically: that relaunches `claude`, which is the user's call.
     */
    private fun settleStale(sessionId: String) {
        settleWhenListed = null
        val open = _open.value ?: return
        if (open.session.id != sessionId) return
        val row = _state.value.sessions.firstOrNull { it.id == sessionId }
        if (row?.isLive != true) dropPaste(sessionId)
        when {
            row == null -> {
                _open.value = null
                settings.lastSessionId = null
            }
            row.isLive -> {
                attach(sessionId, force = true)
                // Held and keys blocked until answered, as for any re-attach.
                if (settleRetried != sessionId) {
                    settleRetried = sessionId
                    reattaching = sessionId
                } else {
                    // Refused twice: what was held is given up, not left waiting on a third answer.
                    dropPaste(sessionId)
                }
            }
            else -> {
                open.terminal.markExited()
                _open.value = open.copy(session = row)
            }
        }
    }

    // ---- Actions ----

    fun attach(sessionId: String, force: Boolean = false) {
        if (!force && _open.value?.session?.id == sessionId) return
        // A share held for another session would otherwise land whenever that one is next shown.
        if (holdsShareForOther(sessionId)) giveUpShare("another session was opened")
        quietAttach = null
        // Another session's re-attach is superseded: the server drops its answer.
        if (reattaching != sessionId) reattaching = null
        _pending.value = sessionId
        sent(sessionId, connection.send(ClientType.SESSION_ATTACH, Protocol.encode(SessionIdPayload(sessionId))))
    }

    /** Open a row from the drawer: attach a live one, revive a stale one. */
    fun openRow(session: SessionInfo) {
        if (session.isLive && _open.value?.session?.id == session.id) {
            // Already on screen: asking for it is a use, and a quiet re-attach in flight is now ours.
            quietAttach = null
            used()
        } else if (session.isLive) attach(session.id)
        else if (session.revivable) revive(session.id)
        else _messages.tryEmit("${session.name} can't be revived")
    }

    /** A link or notification named this session: open it the way a tap on its row would. */
    fun openById(sessionId: String) {
        val row = _state.value.sessions.firstOrNull { it.id == sessionId }
        if (row != null) openRow(row) else attach(sessionId, force = true)
    }

    /** A null or blank `account` lets the server pick: the project's, else the configured one. */
    fun create(name: String?, cwd: String?, account: String? = null) {
        _pending.value = ""
        pendingRequest = connection.send(
            ClientType.SESSION_CREATE,
            Protocol.encode(
                SessionCreatePayload(
                    name = name?.ifBlank { null }, cwd = cwd?.ifBlank { null }, cols = columns, rows = rows,
                    account = account?.ifBlank { null },
                ),
            ),
        )
    }

    fun revive(sessionId: String) {
        // Never into a relaunch: the new process is not at a prompt yet.
        dropPaste(sessionId)
        quietAttach = null
        _pending.value = sessionId
        val payload = Protocol.encode(SessionRevivePayload(sessionId, columns, rows))
        sent(sessionId, connection.send(ClientType.SESSION_REVIVE, payload))
    }

    fun openFromHistory(claudeSessionId: String, cwd: String, mode: String, account: String?) {
        _pending.value = ""
        pendingRequest = connection.send(
            ClientType.SESSION_OPEN,
            Protocol.encode(SessionOpenPayload(claudeSessionId, cwd, mode, account, columns, rows)),
        )
    }

    fun fork(sessionId: String) = connection.send(ClientType.SESSION_FORK, Protocol.encode(SessionIdPayload(sessionId)))

    fun rename(sessionId: String, name: String) =
        connection.send(ClientType.SESSION_RENAME, Protocol.encode(SessionRenamePayload(sessionId, name)))

    fun terminate(sessionId: String) =
        connection.send(ClientType.SESSION_TERMINATE, Protocol.encode(SessionIdPayload(sessionId)))

    fun delete(sessionId: String) = connection.send(ClientType.SESSION_DELETE, Protocol.encode(SessionIdPayload(sessionId)))

    fun move(sessionId: String, categoryId: String?) =
        connection.send(ClientType.SESSION_MOVE, Protocol.encode(SessionMovePayload(sessionId, categoryId)))

    fun createCategory(name: String) = connection.send(ClientType.CATEGORY_CREATE, Protocol.encode(CategoryCreatePayload(name)))

    fun renameCategory(id: String, name: String) =
        connection.send(ClientType.CATEGORY_RENAME, Protocol.encode(CategoryRenamePayload(id, name)))

    fun deleteCategory(id: String) = connection.send(ClientType.CATEGORY_DELETE, Protocol.encode(CategoryIdPayload(id)))

    fun toggleCategory(id: String, collapsed: Boolean) {
        // Optimistic: the drawer folds at once; the server echoes the same state.
        _state.value = _state.value.copy(categories = _state.value.categories.map { if (it.id == id) it.copy(collapsed = collapsed) else it })
        connection.send(ClientType.CATEGORY_TOGGLE, Protocol.encode(CategoryTogglePayload(id, collapsed)))
    }

    /** Send keys to the open session (the keys bar). */
    fun type(text: String) {
        val open = _open.value ?: return
        open.terminal.write(text)
    }

    /** Paste into the open session (Paste key): held or refused exactly as a share to it is. */
    fun paste(text: String) {
        val open = _open.value ?: return
        shareTo(open.session.id, text)
    }

    /** Text pasted or shared to the app, waiting for its session to be attached: session id to text. */
    private var pendingPaste: Pair<String, String>? = null

    /** The id of the last attach/revive sent for [pendingPaste]'s session; null when none went out. */
    private var pasteRequest: String? = null

    /** The last attach/revive: session id to request id. A share made while it is in flight waits for it. */
    private var lastAttach: Pair<String, String?>? = null

    /** An attach or revive of [sessionId] went out as [request]. */
    private fun sent(sessionId: String, request: String?) {
        pendingRequest = request
        lastAttach = sessionId to request
        if (pendingPaste?.first == sessionId) pasteRequest = request
    }

    /** Give the held share up, saying why, so it can't be pasted some later time. */
    private fun giveUpShare(why: String) {
        pendingPaste = null
        _messages.tryEmit("Not pasted: $why")
    }

    /**
     * Share-to: paste [text] into [sessionId], opening it first when it is not the open one.
     * Never presses Enter: what was shared is left in the prompt to read and send. A stopped
     * session is not revived for it (that relaunches `claude`): the user is told instead.
     * The open session may have stopped while the upload ran or the picker was up: say so, or
     * the text vanishes without a word.
     * While the session is not attached yet (re-attaching, no socket) the text is held.
     */
    fun shareTo(sessionId: String, text: String) {
        val open = _open.value?.takeIf { it.session.id == sessionId }
        // The row first: a stop by another viewer sends no exit for the terminal to see.
        val row = _state.value.sessions.firstOrNull { it.id == sessionId } ?: open?.session
        if (row != null && !row.isLive) {
            if (open != null) openWasStopped(open) else notPasted(sessionId)
            return
        }
        // A share held for another session means its attach is on the way, which leaves this one.
        val leaving = holdsShareForOther(sessionId)
        if (open != null && !leaving && connection.isConnected && reattaching != sessionId && settleWhenListed != sessionId) {
            // An exited shell's terminal takes no keys, whatever its row still says.
            if (open.terminal.isRunning) open.terminal.paste(text) else openWasStopped(open)
            return
        }
        val held = pendingPaste?.takeIf { it.first == sessionId }?.second.orEmpty()
        // The open session's re-attach is on its way already, or comes with the next connect.
        if (open == null || leaving) attach(sessionId, force = true)
        pendingPaste = sessionId to held + text
        pasteRequest = lastAttach?.takeIf { it.first == sessionId }?.second
    }

    private fun holdsShareForOther(sessionId: String) = pendingPaste.let { it != null && it.first != sessionId }

    /** [sessionId] is not running: a share held for it is given up. */
    private fun dropPaste(sessionId: String) {
        if (pendingPaste?.first != sessionId) return
        pendingPaste = null
        notPasted(sessionId)
    }

    private fun openWasStopped(open: Open) {
        _messages.tryEmit("${open.session.name} was stopped: nothing was pasted")
    }

    private fun notPasted(sessionId: String) {
        val name = _state.value.sessions.firstOrNull { it.id == sessionId }?.name ?: "the session"
        _messages.tryEmit("Not pasted: $name is not running")
    }

    /** The terminal view's grid changed. */
    fun onViewSize(columns: Int, rows: Int) {
        this.columns = columns
        this.rows = rows
        val open = _open.value ?: return
        val before = gridOf(open.terminal)
        open.terminal.updateSize(columns, rows)
        val after = gridOf(open.terminal)
        // Held, so the PTY stays behind: unmarked, it is at the grid this one just left.
        if (open.terminal.holdingSize && after != before) {
            val id = open.session.id
            viewerResync.resized(id, viewerResync.ptySize(id) ?: before, id, after)
        }
    }

    private fun gridOf(terminal: RemoteTerminalSession) =
        ViewerResync.Size(terminal.getEmulator().columns, terminal.getEmulator().rows)

    // ---- Sink (the open terminal) ----

    override fun input(sessionId: String, data: String) {
        // Not attached on this socket yet: the server would only answer "Not attached".
        if (reattaching == sessionId) return
        connection.send(ClientType.TERMINAL_DATA, Protocol.encode(TerminalDataPayload(sessionId, data)))
        // Focus and mouse-motion reports still reach the program, but nobody used the phone.
        if (!TerminalInput.isAutomatic(data)) used()
    }

    override fun reply(sessionId: String, data: String) {
        if (reattaching == sessionId) return
        connection.send(ClientType.TERMINAL_DATA, Protocol.encode(TerminalDataPayload(sessionId, data)))
    }

    /** The app came back to the foreground: a use, as input is. */
    fun resumed() = used()

    /**
     * The phone was used. Re-attach the open session if another viewer resized it: the snapshot
     * replays the server's screen and show() sends this grid back. Else push a held size.
     */
    private fun used() {
        val open = _open.value ?: return
        // Stopped: an attach would be refused over its Revive screen, and it has no PTY to size.
        if (!open.session.isLive) return
        val id = open.session.id
        val canAttach = _pending.value == null && reattaching == null
        // An attach already in flight for this session replays its screen; another's does not.
        val replaying = _pending.value == id || reattaching == id
        val outsized = viewerResync.take(id, canAttach, replaying)
        if (outsized != null) attach(outsized, force = true)
        else if (canAttach) open.terminal.releaseSize()
    }

    override fun resize(sessionId: String, columns: Int, rows: Int) {
        connection.send(ClientType.TERMINAL_RESIZE, Protocol.encode(TerminalResizePayload(sessionId, columns, rows)))
    }

    override fun screenUpdated() {
        onScreenUpdated?.invoke()
    }

    override fun clipboard(text: String) {
        onClipboard?.invoke(text)
    }

    // ---- Messages ----

    private fun handle(env: Envelope) {
        _state.value = SessionsReducer.reduce(_state.value, env)
        when (env.type) {
            ServerType.SESSION_LIST -> {
                listFresh = true
                val stale = settleWhenListed
                if (stale != null) settleStale(stale) else refreshOpen()
            }
            ServerType.TERMINAL_DATA -> {
                val data = Protocol.decode<TerminalDataPayload>(env.payload) ?: return
                val open = _open.value ?: return
                if (open.session.id != data.sessionId) return
                val pty = viewerResync.ptySize(open.session.id)
                // The server's catch-up snapshot (RIS first, terminal-output.ts) is drawn at the
                // PTY's size, which another viewer set: replay it there, keeping our grid.
                if (pty != null && data.data.startsWith(ServerType.CATCH_UP_RESET)) open.terminal.replayAt(pty.columns, pty.rows, data.data)
                else open.terminal.feed(data.data)
            }
            ServerType.TERMINAL_RESIZED -> {
                val p = Protocol.decode<TerminalResizePayload>(env.payload) ?: return
                viewerResync.resized(
                    p.sessionId, ViewerResync.Size(p.cols, p.rows), _open.value?.session?.id, ViewerResync.Size(columns, rows),
                )
            }
            ServerType.SESSION_ATTACHED -> {
                val p = Protocol.decode<SessionAttachedPayload>(env.payload) ?: return
                show(p.session, p.scrollback, env.id)
            }
            ServerType.SESSION_CREATED, ServerType.SESSION_FORKED -> {
                // The server attached this connection to it: show it.
                val p = Protocol.decode<SessionPayload>(env.payload) ?: return
                show(p.session, p.scrollback, env.id)
            }
            ServerType.SESSION_UPDATED -> {
                val p = Protocol.decode<SessionPayload>(env.payload) ?: return
                val open = _open.value ?: return
                if (open.session.id != p.session.id) return
                _open.value = open.copy(session = p.session)
                // Stopped elsewhere: the server detached this socket, so keys would only draw
                // "Not attached". An exited shell stays attachable: `terminal.exit` stops that
                // one, after its last output.
                if (!p.session.attachable) open.terminal.markExited()
                // Revived elsewhere: a stop detached this socket, and an exit stopped the terminal's
                // keys, so attach again. The size stays the reviver's until the phone is used.
                if (!open.session.isLive && p.session.isLive) {
                    attach(p.session.id, force = true)
                    reattaching = p.session.id
                    quietAttach = p.session.id
                }
            }
            ServerType.SESSION_RENAMED -> refreshOpen()
            ServerType.TERMINAL_EXIT -> {
                val p = Protocol.decode<ExitPayload>(env.payload) ?: return
                _open.value?.let { if (it.session.id == p.sessionId) it.terminal.markExited() }
            }
            ServerType.SESSION_TERMINATED -> {
                val p = Protocol.decode<SessionIdPayload>(env.payload) ?: return
                _open.value?.let { if (it.session.id == p.sessionId) it.terminal.markExited() }
                refreshOpen()
            }
            ServerType.SESSION_DELETED -> {
                val p = Protocol.decode<SessionIdPayload>(env.payload) ?: return
                if (pendingPaste?.first == p.sessionId) giveUpShare("the session was deleted")
                if (_open.value?.session?.id == p.sessionId) {
                    _open.value = null
                    settings.lastSessionId = null
                }
            }
            ServerType.SESSION_ERROR -> {
                val p = Protocol.decode<SessionErrorPayload>(env.payload)
                // Another request's error (a superseded re-attach, a rename) fails nothing in flight here.
                val answersPending = env.id != null && env.id == pendingRequest
                val failed = if (answersPending) _pending.value else null
                if (answersPending) _pending.value = null
                if (failed != null && p?.message == "Session not found") {
                    if (failed == reattaching) {
                        // The open session did not survive a server restart.
                        reattaching = null
                        if (listFresh) settleStale(failed) else settleWhenListed = failed
                        return
                    }
                }
                // The session a share waited for did not attach. By the share's own request: an
                // earlier answer may have cleared [pending]. After the return above, whose
                // settleStale() keeps the share when the session is attached once more.
                if (env.id != null && env.id == pasteRequest) pendingPaste?.let { dropPaste(it.first) }
                if (failed != null && p?.message == "Session not found") {
                    if (failed == settings.lastSessionId && _open.value == null) {
                        // The last session is gone (a server restart parks it): start on the list.
                        settings.lastSessionId = null
                        return
                    }
                }
                if (failed != null && failed == reattaching) reattaching = null
                _messages.tryEmit(p?.message ?: "Session error")
                // A share's session was attached in place of the open one, which still needs it.
                val waiting = reattaching
                if (failed != null && waiting != null) attach(waiting, force = true)
            }
            ServerType.ERROR -> Protocol.decode<MessagePayload>(env.payload)?.let {
                // A server older than the app answers `app.state` this way; nothing to tell the user.
                if (!it.message.startsWith("Unknown message type")) _messages.tryEmit(it.message)
            }
        }
    }

    /** Has a running shell: a stopped row is not attachable, an exited one is but is terminated. */
    private val SessionInfo.isLive: Boolean get() = attachable && status != "terminated"

    private fun refreshOpen() {
        val open = _open.value ?: return
        val row = _state.value.sessions.firstOrNull { it.id == open.session.id } ?: return
        if (row != open.session) _open.value = open.copy(session = row)
    }

    private fun show(session: SessionInfo, scrollback: String?, request: String?) {
        _pending.value = null
        // This connection is on [session] now, whichever one was waiting to be re-attached.
        reattaching = null
        if (settleRetried == session.id) settleRetried = null
        val quiet = quietAttach == session.id
        if (quiet) quietAttach = null
        val current = _open.value
        // Reviving the open session answers `session.created` with no scrollback: keep the
        // screen it had and carry on below it, instead of a blank terminal.
        val terminal = if (scrollback == null && current != null && current.session.id == session.id) {
            // Only the user's own revive gets here: its PTY is new, so no outsized mark survives.
            viewerResync.attached(session.id)
            current.terminal.also { it.revived() }
        } else {
            // The snapshot is drawn at the session's size: replay it there, then updateSize()
            // below reflows to this grid, as the web client does. Fed at our grid instead,
            // a snapshot drawn on a wider screen lands in the wrong cells.
            val replay = !scrollback.isNullOrEmpty() && session.cols >= 4 && session.rows >= 4
            RemoteTerminalSession(session.id, if (replay) session.cols else columns, if (replay) session.rows else rows, this).also {
                if (!scrollback.isNullOrEmpty()) it.feed(scrollback)
                // A fresh snapshot holds the whole screen: no stale outsized mark survives it.
                viewerResync.attached(session.id)
            }
        }
        _open.value = Open(session, terminal)
        settings.lastSessionId = session.id
        if (session.id in _state.value.notices) {
            _state.value = SessionsReducer.clearNotice(_state.value, session.id)
            connection.send(ClientType.NOTIFICATION_DISMISS, Protocol.encode(SessionIdPayload(session.id)))
        }
        // The server's PTY takes this phone's grid, as the web client does on attach. Not when
        // another viewer just revived the session: its size stands until the phone is used.
        if (quiet) {
            terminal.holdSize()
            if (session.cols >= 4 && session.rows >= 4) {
                viewerResync.resized(
                    session.id, ViewerResync.Size(session.cols, session.rows), session.id, ViewerResync.Size(columns, rows),
                )
            }
        }
        terminal.updateSize(columns, rows)
        pendingPaste?.let { (id, text) ->
            if (id != session.id) {
                if (askedAfterShare(request)) giveUpShare("another session was opened")
            } else if (!session.isLive) {
                dropPaste(id)
            } else {
                pendingPaste = null
                terminal.paste(text)
            }
        }
    }

    /**
     * Whether [request] was sent after the held share's own. An earlier one's answer can still
     * arrive (the open session's re-attach): the share's session is on its way behind it.
     * Request ids count up ([Connection.send]).
     */
    private fun askedAfterShare(request: String?): Boolean {
        val share = pasteRequest?.toLongOrNull() ?: return true
        val answered = request?.toLongOrNull() ?: return true
        return answered > share
    }
}
