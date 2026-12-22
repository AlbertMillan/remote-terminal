package com.clauderemote.app.sessions

import com.clauderemote.app.data.SessionMemory
import com.clauderemote.app.net.Connection
import com.clauderemote.app.protocol.ClientType
import com.clauderemote.app.protocol.Envelope
import com.clauderemote.app.protocol.Protocol
import com.clauderemote.app.protocol.SessionInfo
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * [SessionStore]'s recovery path against a scripted /ws: the open session is re-attached on
 * every connect, and one a server restart parked is stopped and offered for revive, never
 * left typing into a socket that is not attached to it.
 */
class SessionStoreTest {
    private lateinit var server: MockWebServer
    private val executor = Executors.newSingleThreadExecutor()
    private val scope = CoroutineScope(SupervisorJob() + executor.asCoroutineDispatcher())
    private val sockets = LinkedBlockingQueue<WebSocket>()
    private val received: MutableList<Envelope> = Collections.synchronizedList(mutableListOf())

    /** What the fake server says about s1: live before the "restart", parked after it. */
    @Volatile private var s1Live = true

    /** Leave `session.attach` unanswered, for the test to answer itself. */
    @Volatile private var holdAttach = false

    private val memory = object : SessionMemory {
        override var lastSessionId: String? = "s1"
    }

    private fun session(live: Boolean) = """{"id":"s1","name":"one","shell":"pwsh.exe","cwd":"C:\\p",
        "createdAt":"2026-11-06T10:00:00.000Z","lastAccessedAt":"2026-11-06T10:00:00.000Z",
        "status":"${if (live) "running" else "idle"}","cols":80,"rows":24,"attachable":$live,
        "categoryId":null,"sortOrder":0,"isFork":false,"claudeSessionId":null,"spawnedBy":null,
        "permissionMode":null,"access":null,"claudeName":null,"account":"work","accountWarning":null,
        "revivable":${!live}}""".replace("\n", "").replace("  ", "")

    private fun upgrade() = MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            sockets += webSocket
            allSockets += webSocket
            webSocket.send("""{"type":"auth.success","payload":{"userId":"u","loginName":"me","displayName":"Me"}}""")
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val env = Protocol.json.decodeFromString(Envelope.serializer(), text)
            received += env
            val id = env.id
            when (env.type) {
                ClientType.SESSION_LIST ->
                    webSocket.send("""{"type":"session.list","id":"$id","payload":{"sessions":[${session(s1Live)}]}}""")
                ClientType.SESSION_ATTACH -> if (!holdAttach) webSocket.send(
                    if (s1Live) """{"type":"session.attached","id":"$id","payload":{"session":${session(true)},"scrollback":"hello"}}"""
                    else """{"type":"session.error","id":"$id","payload":{"message":"Session not found"}}""",
                )
                ClientType.SESSION_REVIVE -> {
                    s1Live = true
                    webSocket.send("""{"type":"session.created","id":"$id","payload":{"session":${session(true)}}}""")
                }
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }
    })

    /** Every server-side socket, so teardown can close the ones still open. */
    private val allSockets: MutableList<WebSocket> = Collections.synchronizedList(mutableListOf())

    @Before
    fun setUp() {
        server = MockWebServer()
        repeat(4) { server.enqueue(upgrade()) }
        server.start()
    }

    @After
    fun tearDown() {
        scope.cancel()
        executor.shutdownNow()
        allSockets.toList().forEach { runCatching { it.close(1001, null) } }
        server.shutdown()
    }

    private fun <T> onMain(block: () -> T): T = runBlocking { withContext(scope.coroutineContext) { block() } }

    private fun waitFor(what: String, check: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 5_000
        while (System.currentTimeMillis() < deadline) {
            if (onMain(check)) return
            Thread.sleep(20)
        }
        throw AssertionError("timed out waiting for $what")
    }

    @Test
    fun aSessionParkedByARestartIsStoppedAndRevivedInPlace() {
        val connection = Connection(OkHttpClient(), scope, retryDelaysMs = listOf(50))
        val store = onMain { SessionStore(connection, memory, scope) }
        val shown = Collections.synchronizedList(mutableListOf<String>())
        scope.launch { store.messages.collect { shown += it } }
        onMain { connection.connect(server.url("/ws").toString()) }

        waitFor("the last session re-attached") { store.open.value?.session?.attachable == true }
        val terminal = onMain { store.open.value!!.terminal }
        assertTrue(terminal.isRunning)

        // The server restarts: the session is parked, not in memory.
        s1Live = false
        sockets.poll(5, TimeUnit.SECONDS)!!.close(1001, "restart")
        waitFor("the open session marked stale") { store.open.value?.session?.attachable == false }

        val open = onMain { store.open.value!! }
        assertSame("the screen it had is kept", terminal, open.terminal)
        assertFalse("its keys stop", terminal.isRunning)
        assertTrue(open.session.revivable)
        assertEquals("s1", memory.lastSessionId)

        received.clear()
        onMain { store.type("x") }
        Thread.sleep(150)
        assertTrue("no key reaches a socket not attached to it", received.none { it.type == ClientType.TERMINAL_DATA })

        // Revive answers session.created without scrollback: same terminal, running again.
        onMain { store.revive("s1") }
        waitFor("the revive answered") { store.open.value?.session?.attachable == true }
        assertSame(terminal, onMain { store.open.value!!.terminal })
        assertTrue(terminal.isRunning)
        onMain { store.type("y") }
        waitFor("a key sent after revive") {
            received.any { it.type == ClientType.TERMINAL_DATA && (it.payload as JsonObject)["data"]?.jsonPrimitive?.content == "y" }
        }

        assertTrue("a restart is not an error to show: $shown", shown.isEmpty())
        onMain { connection.disconnect() }
    }

    /** The last session attached on a phone of 48x30, with `session.updated` sent by hand. */
    private inner class Viewer {
        val connection = Connection(OkHttpClient(), scope, retryDelaysMs = listOf(50))
        val store = onMain { SessionStore(connection, memory, scope) }
        private val socket: WebSocket

        init {
            onMain {
                store.onViewSize(48, 30)
                connection.connect(server.url("/ws").toString())
            }
            waitFor("the last session attached") { store.open.value?.session?.attachable == true }
            socket = sockets.poll(5, TimeUnit.SECONDS)!!
            waitFor("its size sent") { resizes() == 1 }
        }

        fun send(message: String) {
            socket.send(message)
        }

        fun updated(row: String) = send("""{"type":"session.updated","payload":{"session":$row}}""")

        fun attaches() = received.count { it.type == ClientType.SESSION_ATTACH }

        fun resizes() = received.count { it.type == ClientType.TERMINAL_RESIZE }

        /** Another viewer stops the session and revives it: wait for the re-attach to be answered. */
        fun revivedElsewhere(stopped: String = session(false)) {
            updated(stopped)
            waitFor("the stop shown") { store.open.value?.session == Protocol.json.decodeFromString<SessionInfo>(stopped) }
            received.clear()
            updated(session(true))
            waitFor("attached again") { attaches() == 1 }
            waitFor("the attach answered") { store.pending.value == null }
        }

        /** Nothing more is on its way: the server has read everything sent before this. */
        fun settle() {
            val before = received.count { it.type == ClientType.SESSION_LIST }
            onMain { connection.send(ClientType.SESSION_LIST) }
            waitFor("the server caught up") { received.count { it.type == ClientType.SESSION_LIST } > before }
        }

        fun close() = onMain { connection.disconnect() }

        val shown: MutableList<String> = Collections.synchronizedList(mutableListOf<String>())

        init {
            scope.launch { store.messages.collect { shown += it } }
        }

        fun typed() = received.toList().filter { it.type == ClientType.TERMINAL_DATA }
            .map { (it.payload as JsonObject)["data"]!!.jsonPrimitive.content }

        /** The server restarts and leaves the re-attach unanswered: its id, and the new socket. */
        fun reattachHeld(): Pair<String, WebSocket> {
            holdAttach = true
            received.clear()
            socket.close(1001, "restart")
            waitFor("the re-attach sent") { attaches() == 1 }
            val id = received.toList().first { it.type == ClientType.SESSION_ATTACH }.id!!
            return id to sockets.poll(5, TimeUnit.SECONDS)!!
        }

        fun attached(to: Pair<String, WebSocket>) {
            to.second.send("""{"type":"session.attached","id":"${to.first}","payload":{"session":${session(true)},"scrollback":"hello"}}""")
        }

        fun refused(to: Pair<String, WebSocket>, message: String) {
            to.second.send("""{"type":"session.error","id":"${to.first}","payload":{"message":"$message"}}""")
        }
    }

    @Test
    fun aPasteDuringAReattachIsPastedOnceAttached() {
        val v = Viewer()
        val reattach = v.reattachHeld()

        onMain {
            v.store.paste("first ")
            v.store.paste("second")
        }
        v.settle()
        assertEquals(emptyList<String>(), v.typed())

        v.attached(reattach)
        waitFor("the paste sent") { v.typed() == listOf("first second") }
        v.settle()
        assertEquals("once", listOf("first second"), v.typed())
        assertTrue(v.shown.isEmpty())
        v.close()
    }

    @Test
    fun aPasteWithNoSocketIsPastedAfterTheReconnect() {
        val v = Viewer()
        onMain { v.connection.disconnect() }
        received.clear()

        onMain {
            v.store.paste("hi")
            v.connection.connect(server.url("/ws").toString())
        }
        waitFor("the paste sent") { v.typed() == listOf("hi") }
        v.close()
    }

    @Test
    fun aPasteHeldForASessionTheRestartParkedIsReportedAndNeverPastedIntoItsRevival() {
        val v = Viewer()
        s1Live = false
        val reattach = v.reattachHeld()
        onMain { v.store.paste("hi") }
        v.refused(reattach, "Session not found")
        waitFor("the user told") { v.shown.toList() == listOf("Not pasted: one is not running") }

        onMain { v.store.revive("s1") }
        waitFor("the revive answered") { v.store.open.value?.session?.attachable == true }
        v.settle()
        assertEquals(emptyList<String>(), v.typed())
        v.close()
    }

    @Test
    fun aPasteHeldForARefusedReattachIsReported() {
        val v = Viewer()
        val reattach = v.reattachHeld()
        onMain { v.store.paste("hi") }
        v.refused(reattach, "boom")
        waitFor("the user told") { v.shown.toList() == listOf("Not pasted: one is not running", "boom") }
        v.settle()
        assertEquals(emptyList<String>(), v.typed())
        v.close()
    }

    @Test
    fun aPasteHeldForASessionLeftBeforeItAttachedIsReported() {
        val v = Viewer()
        val reattach = v.reattachHeld()
        onMain {
            v.store.paste("hi")
            v.store.attach("s2")
        }
        waitFor("the user told") { v.shown.toList() == listOf("Not pasted: one was left before it attached") }

        // Back to the first one: what was held for it does not come back.
        onMain { v.store.attach("s1", force = true) }
        v.attached(reattach)
        v.settle()
        assertEquals(emptyList<String>(), v.typed())
        v.close()
    }

    @Test
    fun aShareRetriedAfterItsAttachWentUnansweredIsTypedOnce() {
        val v = Viewer()
        holdAttach = true
        onMain { v.store.shareTo("s2", "hi") }
        // Read before the restart, or it is taken for the re-attach.
        v.settle()

        v.attached(v.reattachHeld())
        waitFor("the open session re-attached") { v.store.pending.value == null }

        received.clear()
        onMain { v.store.shareTo("s2", "hi") }
        waitFor("the attach sent again") { v.attaches() == 1 }
        val id = received.toList().first { it.type == ClientType.SESSION_ATTACH }.id
        val other = session(true).replace("\"id\":\"s1\"", "\"id\":\"s2\"")
        allSockets.last().send("""{"type":"session.attached","id":"$id","payload":{"session":$other,"scrollback":"hello"}}""")
        waitFor("the paste sent") { v.typed().isNotEmpty() }
        v.settle()
        assertEquals(listOf("hi"), v.typed())
        v.close()
    }

    @Test
    fun aPasteWhileALiveSessionIsAttachedAgainAfterARefusalIsHeld() {
        val v = Viewer()
        val reattach = v.reattachHeld()
        v.settle()
        received.clear()
        // The fresh list shows it live: revived elsewhere since the refusal.
        v.refused(reattach, "Session not found")
        waitFor("attached again") { v.attaches() == 1 }
        val id = received.toList().first { it.type == ClientType.SESSION_ATTACH }.id!!

        onMain { v.store.paste("hi") }
        v.settle()
        assertEquals(emptyList<String>(), v.typed())

        v.attached(id to reattach.second)
        waitFor("the paste sent") { v.typed() == listOf("hi") }
        v.close()
    }

    @Test
    fun aStoppedSessionRevivedElsewhereIsAttachedAgainWithoutTakingItsSize() {
        val v = Viewer()
        v.revivedElsewhere()
        v.settle()
        assertTrue(onMain { v.store.open.value!!.terminal.isRunning })
        assertEquals("the reviver's size stands", 0, v.resizes())
        assertEquals("the phone keeps its own grid", 48, onMain { v.store.open.value!!.terminal.getEmulator().columns })

        // The keyboard changes the grid: still not a use.
        onMain { v.store.onViewSize(48, 20) }
        v.settle()
        assertEquals(0, v.resizes())

        // Using it replays the screen and takes the size.
        onMain { v.store.type("y") }
        waitFor("attached on use") { v.attaches() == 2 }
        waitFor("the size sent") { v.resizes() == 1 }
        v.close()
    }

    @Test
    fun anExitedSessionRevivedElsewhereTakesKeysAgain() {
        val v = Viewer()
        v.send("""{"type":"terminal.exit","payload":{"sessionId":"s1","exitCode":0}}""")
        waitFor("the exit shown") { !v.store.open.value!!.terminal.isRunning }

        // An exited shell's row is still attachable: only its status says it is dead.
        v.revivedElsewhere(session(true).replace("\"status\":\"running\"", "\"status\":\"terminated\""))
        assertTrue(onMain { v.store.open.value!!.terminal.isRunning })
        onMain { v.store.type("y") }
        waitFor("the key sent") { received.any { it.type == ClientType.TERMINAL_DATA } }
        v.close()
    }

    @Test
    fun aHeldSizeIsSentOnUseWhenTheGridNeverChanged() {
        val v = Viewer()
        onMain { v.store.onViewSize(80, 24) }
        waitFor("the size sent") { v.resizes() == 2 }
        v.revivedElsewhere()
        v.settle()
        assertEquals(0, v.resizes())
        onMain { v.store.resumed() }
        waitFor("the grid sent") { v.resizes() == 1 }
        assertEquals("no other viewer resized it: no re-attach", 1, v.attaches())
        v.close()
    }

    @Test
    fun aGridChangeWhileHeldReattachesOnTheNextUse() {
        val v = Viewer()
        onMain { v.store.onViewSize(80, 24) }
        waitFor("the size sent") { v.resizes() == 2 }
        v.revivedElsewhere()

        // The keyboard opens and closes: what was drawn meanwhile may be in the wrong cells.
        onMain {
            v.store.onViewSize(80, 12)
            v.store.onViewSize(80, 24)
            v.store.onViewSize(80, 12)
        }
        v.settle()
        assertEquals(0, v.resizes())
        assertEquals(1, v.attaches())

        onMain { v.store.resumed() }
        waitFor("the screen replayed") { v.attaches() == 2 }
        waitFor("the size sent") { v.resizes() == 1 }
        v.close()
    }

    @Test
    fun thePhonesOwnReviveTakesTheSizeAtOnce() {
        val v = Viewer()
        v.revivedElsewhere()
        v.updated(session(false))
        waitFor("the stop shown") { v.store.open.value?.session?.attachable == false }
        val terminal = onMain { v.store.open.value!!.terminal }
        received.clear()

        onMain { v.store.revive("s1") }
        waitFor("the revive answered") { v.store.pending.value == null }
        v.settle()
        assertSame(terminal, onMain { v.store.open.value!!.terminal })
        assertEquals("sent although the phone sent this grid before", 1, v.resizes())

        onMain { v.store.onViewSize(48, 20) }
        waitFor("the keyboard's grid sent") { v.resizes() == 2 }
        onMain { v.store.type("y") }
        v.settle()
        assertEquals("no stale outsized mark: no re-attach", 0, v.attaches())
        v.close()
    }

    @Test
    fun tappingTheOpenSessionsRowTakesAHeldSize() {
        val v = Viewer()
        v.revivedElsewhere()
        onMain { v.store.openRow(v.store.open.value!!.session) }
        waitFor("attached for the size") { v.attaches() == 2 }
        waitFor("the size sent") { v.resizes() == 1 }
        v.close()
    }

    @Test
    fun theEmulatorsOwnAnswersAreNotAUse() {
        val v = Viewer()
        v.revivedElsewhere()
        // The relaunched program asks where the cursor is; the emulator answers by itself.
        v.send("""{"type":"terminal.data","payload":{"sessionId":"s1","data":"\u001b[6n"}}""")
        waitFor("the answer sent") { received.any { it.type == ClientType.TERMINAL_DATA } }
        v.settle()
        assertEquals(1, v.attaches())
        assertEquals(0, v.resizes())
        v.close()
    }

    @Test
    fun aStoppedSessionIsNotReattachedOnUse() {
        val v = Viewer()
        val shown = Collections.synchronizedList(mutableListOf<String>())
        scope.launch { v.store.messages.collect { shown += it } }
        // The reviver's 80x24 is not the phone's grid: marked outsized.
        v.revivedElsewhere()
        s1Live = false
        v.updated(session(false))
        waitFor("the stop shown") { v.store.open.value?.session?.attachable == false }
        received.clear()

        onMain {
            v.store.onViewSize(48, 20)
            v.store.resumed()
        }
        v.settle()
        assertEquals(0, v.attaches())
        assertEquals(0, v.resizes())
        assertTrue("nothing to say over the Revive screen: $shown", shown.isEmpty())
        v.close()
    }

    @Test
    fun anOutsizedMarkOutlastsAnotherSessionsFailedRequest() {
        val v = Viewer()
        v.send("""{"type":"terminal.resized","payload":{"sessionId":"s1","cols":268,"rows":50}}""")
        // The fake server leaves session.create unanswered: it is in flight until the error below.
        onMain { v.store.create("two", null) }
        v.settle()
        received.clear()

        onMain { v.store.resumed() }
        v.settle()
        assertEquals(0, v.attaches())
        assertEquals(0, v.resizes())

        v.send("""{"type":"session.error","payload":{"message":"no such folder"}}""")
        waitFor("the create refused") { v.store.pending.value == null }
        onMain { v.store.resumed() }
        waitFor("the screen replayed") { v.attaches() == 1 }
        v.close()
    }

    @Test
    fun theEmulatorsRepliesDoNotTakeTheSizeBackFromAnotherViewer() {
        val connection = Connection(OkHttpClient(), scope, retryDelaysMs = listOf(50))
        val store = onMain { SessionStore(connection, memory, scope) }
        onMain { connection.connect(server.url("/ws").toString()) }
        waitFor("the last session attached") { store.open.value?.session?.attachable == true }
        val socket = sockets.poll(5, TimeUnit.SECONDS)!!
        received.clear()

        // Another viewer resizes, then the program asks where the cursor is.
        socket.send("""{"type":"terminal.resized","payload":{"sessionId":"s1","cols":268,"rows":50}}""")
        socket.send("""{"type":"terminal.data","payload":{"sessionId":"s1","data":"\u001b[6n"}}""")
        waitFor("the cursor position answered") { received.any { it.type == ClientType.TERMINAL_DATA } }
        assertTrue(received.none { it.type == ClientType.SESSION_ATTACH })

        onMain { store.type("x") }
        waitFor("a key re-attaches") { received.any { it.type == ClientType.SESSION_ATTACH } }
        onMain { connection.disconnect() }
    }

    @Test
    fun aLastSessionThatIsGoneStartsOnTheList() {
        s1Live = false
        val connection = Connection(OkHttpClient(), scope, retryDelaysMs = listOf(50))
        val store = onMain { SessionStore(connection, memory, scope) }
        onMain { connection.connect(server.url("/ws").toString()) }
        waitFor("the attach refused") { memory.lastSessionId == null }
        assertNull(store.open.value)
        onMain { connection.disconnect() }
    }
}
