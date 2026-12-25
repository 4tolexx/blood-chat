package bloodchat

import java.util.UUID
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

private const val REPLY_MS = 10_000L
private const val MAX_WAIT_MS = 30_000L
private const val RETRY_MS = 1_500L
/** Someone who reloads the page is gone for a moment only, so wait before saying it. */
private const val OFFLINE_AFTER_MS = 3_000L
/** After this long without a word, ask whether the connection still works. */
private const val QUIET_MS = 60_000L
private const val TYPING_EVERY_MS = 3_000L
private const val TYPING_SHOWN_MS = 5_000L

/** One connection to the server. */
interface Link { fun send(text: String); fun close() }

sealed interface LinkEvent {
    data object Open : LinkEvent
    data class Text(val text: String) : LinkEvent
    /** Over, with the server's code if it gave one. */
    data class Closed(val code: Int?) : LinkEvent
    /** The server doesn't know our session. */
    data object NotLoggedIn : LinkEvent
    /** The server doesn't let us in, most likely because it wants a confirmed email address first. */
    data object Unconfirmed : LinkEvent
}

/** Begins to connect. What happens then is told in order, from any thread. */
fun interface Connector { fun open(events: (LinkEvent) -> Unit): Link }

/** What is true only while we are connected. Someone missing in `online` is someone we aren't told about.
    `live` means that everything the server has is here. `failures` counts tries since that last went forward. */
data class Live(val connected: Boolean = false, val live: Boolean = false, val failures: Int = 0, val online: Map<String, Boolean> = emptyMap(), val typing: Set<String> = emptySet())

/**
 * The connection and the conversations of `me`, as PROTOCOL.md describes them. Follows `web/chat.js` and knows
 * nothing about screens: messages go into `store`, and what is happening right now into `state`.
 *
 * One coroutine in `scope` does everything, one thing after the other, so nothing here needs a lock. `ended` runs
 * in it when the session is over, and nothing touches the store after that except `send`. `unconfirmed` runs each
 * time the server refuses the connection, which it does until an email address is confirmed.
 */
class Chat(
    private val me: String, private val store: ChatStore, private val connector: Connector, private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis, private val jitter: () -> Double = Random::nextDouble, private val ended: suspend () -> Unit,
    private val unconfirmed: () -> Unit = {},
) {
    private val shown = MutableStateFlow(Live())
    val state: StateFlow<Live> = shown.asStateFlow()

    private val work = Channel<suspend () -> Unit>(Channel.UNLIMITED)
    private var running = false
    private var over = false

    private var link: Link? = null
    /** Tells news of this connection from late news of an earlier one. */
    private var current: Any? = null
    private var connected = false
    private var live = false
    private var syncing = false
    private var failures = 0
    /** The messages of a page that isn't complete. */
    private val page = mutableListOf<Message>()
    /** Sent over this connection and not answered, by client id. */
    private val waiting = LinkedHashMap<String, Unsent>()
    private var online = mapOf<String, Boolean>()
    private var typing = setOf<String>()
    private var lastTyping: Pair<String, Long>? = null

    private var reconnect: Timer? = null
    private var overdue: Timer? = null
    private var quiet: Timer? = null
    private val leaving = HashMap<String, Timer>()
    private val writers = HashMap<String, Timer>()

    init {
        scope.launch {
            for (step in work) {
                try { step() } catch (e: Exception) {
                    if (e is CancellationException) currentCoroutineContext().ensureActive()
                    // The server said something we can't read, or the phone couldn't store it. Nothing is lost by asking again.
                    if (running) { drop(); retry() }
                }
                shown.value = Live(connected, live, failures, online, typing)
            }
        }
    }

    // What the app asks for.

    fun start() = post { if (!running && !over) { running = true; connect() } }

    /** Reconnects now if the connection is down, and finds out whether it only looks alive. */
    fun wake() = post { if (running) { if (link == null) connect() else if (connected && !syncing) sync() } }

    /** The phone is on another network. A connection over the old one leads nowhere, so nobody waits for its end. */
    fun moved() = post { if (running) { drop(); failures = 0; connect() } }

    fun stop() = post { halt() }

    /** Returns once the message is stored. From then on it will arrive, whatever happens to the app. */
    suspend fun send(to: String, body: String) {
        val m = Unsent(UUID.randomUUID().toString(), cleanName(to), body, now())
        store.queue(m)
        post { lastTyping = null; if (connected) deliver(m) }
    }

    /** The person has seen everything `peer` wrote to them. */
    suspend fun markRead(peer: String) {
        val latest = store.latestFrom(peer)
        if (latest <= (store.positions()[peer]?.read ?: 0)) return
        store.raise(peer, read = latest)
        post { report(peer, store.positions()[peer]) }
    }

    /** The person is writing to `peer`. Call it as often as you like. */
    fun writing(peer: String) = post {
        val before = lastTyping
        if (live && online[peer] == true && !(before != null && before.first == peer && now() - before.second in 0 until TYPING_EVERY_MS)) {
            lastTyping = peer to now()
            // Never answered, so silence after it means nothing.
            link?.send(typingText(peer))
        }
    }

    private fun post(step: suspend () -> Unit) { work.trySend(step) }

    /** Does something later, unless it is cancelled, even if that happens at the last moment. */
    private inner class Timer(ms: Long, private val step: suspend () -> Unit) {
        private var cancelled = false
        private val job = scope.launch { delay(ms); post { if (!cancelled) step() } }
        fun cancel() { cancelled = true; job.cancel() }
    }

    // The connection.

    private fun connect() {
        reconnect?.cancel(); reconnect = null
        if (link != null || !running) return
        val mine = Any()
        current = mine
        expectReply()
        link = connector.open { event -> post { if (current === mine) happened(event) } }
    }

    private suspend fun happened(event: LinkEvent) {
        when (event) {
            LinkEvent.Open -> {
                // Connecting and answering have ten seconds each, or a slow network would never get through.
                answered()
                connected = true
                // Unsent messages go before the sync, so that its answer can't show them a second time.
                for (m in store.outbox()) deliver(m)
                sync()
            }
            is LinkEvent.Text -> receive(event.text)
            is LinkEvent.Closed -> if (event.code == 4001) finish() else { drop(); retry() }
            LinkEvent.NotLoggedIn -> finish()
            // Something on the way can say the same, so go on until whoever asks the server stops us.
            LinkEvent.Unconfirmed -> { drop(); retry(); unconfirmed() }
        }
    }

    private fun drop() {
        val old = link
        link = null; current = null
        connected = false; live = false; syncing = false
        page.clear(); waiting.clear()
        answered()
        quiet?.cancel(); quiet = null
        for (timer in leaving.values + writers.values) timer.cancel()
        leaving.clear(); writers.clear()
        online = emptyMap(); typing = emptySet(); lastTyping = null
        old?.close()
    }

    private fun retry() {
        // The random part keeps thousands of clients from all returning in the same instant.
        val wait = minOf(MAX_WAIT_MS, 500L shl minOf(failures++, 10)) * (0.5 + jitter() / 2)
        reconnect?.cancel()
        reconnect = Timer(wait.toLong()) { connect() }
    }

    private fun halt() {
        running = false
        reconnect?.cancel(); reconnect = null
        failures = 0
        drop()
    }

    private suspend fun finish() {
        halt()
        over = true
        ended()
    }

    /** A connection can be dead without anyone noticing, so silence after a request ends it. */
    private fun expectReply() {
        if (overdue == null) overdue = Timer(REPLY_MS) { drop(); retry() }
    }

    private fun answered() { overdue?.cancel(); overdue = null }

    private fun transmit(text: String) { link?.send(text); expectReply() }

    private suspend fun sync() {
        syncing = true
        page.clear()
        transmit(syncText(store.syncedTo()))
    }

    private fun deliver(m: Unsent) { if (waiting.put(m.clientId, m) == null) transmit(sendText(m)) }

    /** Tells the server how far we have read, unless it knows. */
    private fun report(peer: String, p: Positions?) { if (live && p != null && p.read > p.reported) transmit(readText(peer, p.read)) }

    private suspend fun reportAll() { for ((peer, p) in store.positions()) report(peer, p) }

    // What the server says.

    private suspend fun receive(text: String) {
        answered()
        quiet?.cancel(); quiet = Timer(QUIET_MS) { if (live && !syncing) sync() }
        when (val said = hear(text)) {
            is Heard.Ack -> { store.acked(said.client_id, said.id, said.created_at); waiting -= said.client_id }
            is Heard.Arrived -> arrived(said)
            is Heard.SyncDone -> synced(said)
            is Heard.Read -> if (said.by == me) store.raise(said.from, read = said.up_to, reported = said.up_to) else store.raise(said.by, readByPeer = said.up_to)
            is Heard.Presence -> presence(said.user, said.online)
            is Heard.Typing -> startTyping(said.from)
            is Heard.Error -> refused(said)
            null -> Unit
        }
        if (syncing || waiting.isNotEmpty()) expectReply()
    }

    private suspend fun arrived(said: Heard.Arrived) {
        val mine = said.from == me
        val m = Message(said.id, if (mine) said.to else said.from, mine, said.body, said.created_at)
        if (!mine) stopTyping(m.peer)
        if (syncing) page += m else store.arrived(listOf(m), m.id)
    }

    private suspend fun synced(said: Heard.SyncDone) {
        // Not the highest id in the page: a new message can come before those it follows.
        store.arrived(page.toList(), said.last_id)
        failures = 0
        if (said.more) return sync()
        page.clear()
        syncing = false
        live = true
        // What was read just before the last connection broke may not have reached the server.
        reportAll()
    }

    private fun presence(user: String, isOnline: Boolean) {
        leaving.remove(user)?.cancel()
        if (isOnline || online[user] != true) { online = online + (user to isOnline); return }
        stopTyping(user)
        leaving[user] = Timer(OFFLINE_AFTER_MS) { leaving -= user; online = online + (user to false) }
    }

    private fun startTyping(peer: String) {
        writers.remove(peer)?.cancel()
        writers[peer] = Timer(TYPING_SHOWN_MS) { stopTyping(peer) }
        typing = typing + peer
    }

    private fun stopTyping(peer: String) {
        writers.remove(peer)?.cancel()
        typing = typing - peer
    }

    private suspend fun refused(said: Heard.Error) {
        val again = said.code == "try_again" || said.code == "slow_down"
        val m = said.client_id?.let(waiting::get)
        when {
            m != null && again -> later { if (m.clientId in waiting) transmit(sendText(m)) }
            m != null -> { store.refused(m.clientId, said.code); waiting -= m.clientId }
            again -> later { if (syncing) sync() else reportAll() }
        }
    }

    /** Asks again in a moment, over the same connection only. */
    private fun later(step: suspend () -> Unit) {
        val mine = current
        Timer(RETRY_MS) { if (current === mine) step() }
    }
}
