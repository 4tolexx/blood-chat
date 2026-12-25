package bloodchat

import android.content.Context
import androidx.room3.Room
import androidx.room3.RoomDatabase.JournalMode
import androidx.room3.withReadTransaction
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.withContext

private const val MESSAGES = "messages-"
private const val OUTBOX = "outbox-"

/** The messages of `me` on this phone. Open it with `RoomStore.open`, and only once at a time. */
class RoomStore private constructor(private val context: Context, private val me: String) : ChatStore {
    internal val messages = Room.databaseBuilder<Messages>(context, "$MESSAGES$me.db").fallbackToDestructiveMigration().build()
    // Without a write-ahead log each change is on the disk before we go on, so an empty battery loses no message either.
    internal val outbox = Room.databaseBuilder<Outbox>(context, "$OUTBOX$me.db").setJournalMode(JournalMode.TRUNCATE).build()
    private val talks = messages.talks()
    private val unsent = outbox.outbox()

    override suspend fun syncedTo() = talks.syncedTo() ?: 0
    override suspend fun arrived(messages: List<Message>, syncedTo: Long) = talks.arrived(messages, syncedTo)
    override suspend fun queue(m: Unsent) = unsent.add(Outgoing(0, m.clientId, m.peer, m.body, m.at, m.failed))
    override suspend fun outbox() = unsent.all().filter { it.failed == null }.map { Unsent(it.clientId, it.peer, it.body, it.at) }

    /** The message is in both files for a moment. If the app ends then, opening the store finishes this. */
    override suspend fun acked(clientId: String, id: Long, at: Long) {
        val m = unsent.find(clientId) ?: return
        talks.acked(m.peer, clientId, StoredMessage(id, 0, true, m.body, at))
        unsent.remove(clientId)
    }

    override suspend fun refused(clientId: String, code: String) = unsent.refuse(clientId, code)
    override suspend fun positions() = talks.conversations().associate { it.peer to Positions(it.read, it.reported, it.readByPeer) }
    override suspend fun raise(peer: String, read: Long, reported: Long, readByPeer: Long) = talks.raise(peer, read, reported, readByPeer)
    override suspend fun latestFrom(peer: String) = talks.latestFrom(peer) ?: 0

    // What the screens show.

    private val changes: Flow<Any> = merge(messages.invalidationTracker.createFlow("conversations", "messages"), outbox.invalidationTracker.createFlow("outbox")).conflate()

    /** What `read` finds, and what is still unsent. The outbox is read first, so a message that has left it by then
        is stored. One that is in both files is in `landed`, which is read at the same instant as the messages. So
        while a message is being acked it is never there twice and never gone. */
    private fun <S, T> looking(read: suspend () -> S, show: (S, List<Outgoing>) -> T): Flow<T> = changes.map {
        val waiting = unsent.all()
        if (waiting.isEmpty()) return@map show(read(), waiting)
        val (stored, landed) = messages.withReadTransaction { read() to talks.landed().toSet() }
        show(stored, waiting.filter { it.clientId !in landed })
    }.distinctUntilChanged()

    /** Every conversation, the one with the newest message first. */
    fun talks(): Flow<List<Talk>> = looking({ talks.talks() }) { stored, waiting ->
        val all = stored.associateByTo(HashMap()) { it.peer }
        for ((peer, theirs) in waiting.groupBy { it.peer }) {
            val before = all[peer]
            // A refused message stays until it is taken away, so it is the last one only until another comes.
            val m = theirs.lastOrNull { it.failed == null } ?: theirs.last().takeIf { before == null || it.at > before.lastAt } ?: continue
            all[peer] = Talk(peer, m.body, m.at, true, before?.unread ?: 0)
        }
        all.values.sortedByDescending { it.lastAt }
    }

    /** The newest `limit` messages with `peer`, oldest first, and after them everything unsent. */
    fun lines(peer: String, limit: Int): Flow<List<Line>> = looking({ talks.newest(peer, limit) }) { stored, waiting ->
        stored.asReversed().map { Line.Stored(it.id, it.body, it.at, it.mine, it.clientId) } +
            waiting.filter { it.peer == peer }.map { Line.Waiting(it.clientId, it.body, it.at, it.failed) }
    }

    fun readByPeer(peer: String): Flow<Long> = changes.map { talks.readByPeer(peer) ?: 0 }.distinctUntilChanged()

    fun close() { messages.close(); outbox.close() }

    /** Takes a refused message away. */
    suspend fun remove(clientId: String) = unsent.removeRefused(clientId)

    /** Closes the store and deletes the messages. What wasn't sent can wait for the same person. */
    suspend fun forget(outboxToo: Boolean) {
        close()
        withContext(Dispatchers.IO) { context.deleteAll { it.startsWith(MESSAGES) || (outboxToo && it.startsWith(OUTBOX)) } }
    }

    companion object {
        /** Whatever another person left on this phone is deleted first. */
        suspend fun open(context: Context, me: String): RoomStore {
            require(me.all { it in 'a'..'z' || it in '0'..'9' || it == '_' }) { "not a username" }
            val ours = setOf("$MESSAGES$me.db", "$OUTBOX$me.db")
            withContext(Dispatchers.IO) { context.deleteAll { name -> (name.startsWith(MESSAGES) || name.startsWith(OUTBOX)) && ours.none(name::startsWith) } }
            val store = RoomStore(context, me)
            for (name in store.talks.landed()) store.unsent.remove(name)
            store.talks.forgetLanded()
            return store
        }

        suspend fun deleteMessages(context: Context) = withContext(Dispatchers.IO) { context.deleteAll { it.startsWith(MESSAGES) } }

        private fun Context.deleteAll(which: (String) -> Boolean) {
            val folder: File = getDatabasePath("any").parentFile ?: return
            for (file in folder.listFiles().orEmpty()) if (which(file.name)) file.delete()
        }
    }
}
