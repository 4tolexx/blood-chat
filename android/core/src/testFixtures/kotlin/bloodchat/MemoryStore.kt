package bloodchat

import java.util.TreeMap

/** The database of a phone, without the phone. `pause` runs before and after each transaction, so that a test
    can end the app at any of those points. What is in here stays when the app is gone. */
open class MemoryStore(private val pause: suspend () -> Unit = {}) : ChatStore {
    private var synced = 0L
    private val messages = TreeMap<Long, Message>()
    private val unsent = LinkedHashMap<String, Unsent>()
    private val read = HashMap<String, Positions>()
    /** The ids of each `arrived`, with its place to sync from. */
    val pages = mutableListOf<Pair<List<Long>, Long>>()

    fun talk(peer: String): List<Message> = synchronized(this) { messages.values.filter { it.peer == peer } }
    fun all(): List<Message> = synchronized(this) { messages.values.toList() }
    fun waiting(): List<Unsent> = synchronized(this) { unsent.values.toList() }

    private suspend fun <T> transaction(work: () -> T): T { pause(); return synchronized(this, work).also { pause() } }

    override suspend fun syncedTo() = transaction { synced }

    override suspend fun arrived(messages: List<Message>, syncedTo: Long) = transaction {
        pages += messages.map { it.id } to syncedTo
        for (m in messages) this.messages.putIfAbsent(m.id, m)
        synced = maxOf(synced, syncedTo)
    }

    override suspend fun queue(m: Unsent) = transaction { unsent[m.clientId] = m }

    override suspend fun outbox() = transaction { unsent.values.filter { it.failed == null } }

    override suspend fun acked(clientId: String, id: Long, at: Long) = transaction {
        val m = unsent.remove(clientId)
        if (m != null) messages.putIfAbsent(id, Message(id, m.peer, true, m.body, at))
    }

    override suspend fun refused(clientId: String, code: String) = transaction { unsent.computeIfPresent(clientId) { _, m -> m.copy(failed = code) }; Unit }

    override suspend fun positions() = transaction { read.toMap() }

    override suspend fun raise(peer: String, read: Long, reported: Long, readByPeer: Long) = transaction {
        val old = this.read[peer] ?: Positions(0, 0, 0)
        this.read[peer] = Positions(maxOf(old.read, read), maxOf(old.reported, reported), maxOf(old.readByPeer, readByPeer))
    }

    override suspend fun latestFrom(peer: String) = transaction { messages.values.lastOrNull { it.peer == peer && !it.mine }?.id ?: 0 }
}
