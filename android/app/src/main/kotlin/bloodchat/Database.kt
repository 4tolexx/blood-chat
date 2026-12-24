package bloodchat

import androidx.room3.ColumnInfo
import androidx.room3.Dao
import androidx.room3.Database
import androidx.room3.Entity
import androidx.room3.Index
import androidx.room3.Insert
import androidx.room3.OnConflictStrategy
import androidx.room3.PrimaryKey
import androidx.room3.Query
import androidx.room3.RoomDatabase
import androidx.room3.Transaction

// Two files. The first is a copy of what the server has, so it can be thrown away when its layout changes.
// The second holds the only copy of what wasn't sent yet, so a change to its layout needs a real migration.

/** `id` is ours alone, and not the other person's name, so that groups fit in later. */
@Entity(tableName = "conversations", indices = [Index("peer", unique = true)])
class Conversation(
    @PrimaryKey(autoGenerate = true) val id: Long,
    val peer: String,
    val read: Long,
    val reported: Long,
    @ColumnInfo(name = "read_by_peer") val readByPeer: Long,
)

/** The index answers what is last and how much is unread without looking at a message. */
@Entity(tableName = "messages", indices = [Index("conversation_id", "id", "mine")])
data class StoredMessage(@PrimaryKey val id: Long, @ColumnInfo(name = "conversation_id") val conversation: Long, val mine: Boolean, val body: String, val at: Long)

/** Messages of ours that are stored here and may still be in the outbox, because two files can't change at once.
    Until the app is opened again it also tells the screen that they are the ones it showed as unsent. */
@Entity(tableName = "landed")
class Landed(@PrimaryKey val id: Long, @ColumnInfo(name = "client_id") val clientId: String)

/** A message for the screen. */
class Newest(val id: Long, val mine: Boolean, val body: String, val at: Long, @ColumnInfo(name = "client_id") val clientId: String?)

/** One row. */
@Entity(tableName = "state")
class State(@PrimaryKey val one: Int, @ColumnInfo(name = "synced_to") val syncedTo: Long)

@Dao
abstract class TalksDao {
    @Query("SELECT synced_to FROM state") abstract suspend fun syncedTo(): Long?
    @Query("INSERT OR IGNORE INTO state (one, synced_to) VALUES (1, 0)") protected abstract suspend fun begin()
    @Query("UPDATE state SET synced_to = max(synced_to, :to)") protected abstract suspend fun moveTo(to: Long)

    @Query("INSERT OR IGNORE INTO conversations (peer, read, reported, read_by_peer) VALUES (:peer, 0, 0, 0)") protected abstract suspend fun know(peer: String)
    @Query("SELECT id FROM conversations WHERE peer = :peer") protected abstract suspend fun idOf(peer: String): Long
    @Insert(onConflict = OnConflictStrategy.IGNORE) protected abstract suspend fun add(messages: List<StoredMessage>)
    @Insert(onConflict = OnConflictStrategy.IGNORE) protected abstract suspend fun add(landed: Landed)

    private suspend fun conversation(peer: String): Long { know(peer); return idOf(peer) }

    @Transaction open suspend fun arrived(messages: List<Message>, syncedTo: Long) {
        for ((peer, theirs) in messages.groupBy { it.peer }) {
            val conversation = conversation(peer)
            add(theirs.map { StoredMessage(it.id, conversation, it.mine, it.body, it.at) })
        }
        begin()
        moveTo(syncedTo)
    }

    @Transaction open suspend fun acked(peer: String, clientId: String, m: StoredMessage) {
        add(listOf(m.copy(conversation = conversation(peer))))
        add(Landed(m.id, clientId))
    }

    @Query("SELECT client_id FROM landed") abstract suspend fun landed(): List<String>
    @Query("DELETE FROM landed") abstract suspend fun forgetLanded()

    @Query("SELECT * FROM conversations") abstract suspend fun conversations(): List<Conversation>
    @Query("SELECT read_by_peer FROM conversations WHERE peer = :peer") abstract suspend fun readByPeer(peer: String): Long?

    @Query("UPDATE conversations SET read = max(read, :read), reported = max(reported, :reported), read_by_peer = max(read_by_peer, :readByPeer) WHERE peer = :peer")
    protected abstract suspend fun move(peer: String, read: Long, reported: Long, readByPeer: Long)

    @Transaction open suspend fun raise(peer: String, read: Long, reported: Long, readByPeer: Long) { know(peer); move(peer, read, reported, readByPeer) }

    @Query(LATEST) abstract suspend fun latestFrom(peer: String): Long?

    @Query(TALKS) abstract suspend fun talks(): List<Talk>
    @Query(LINES) abstract suspend fun newest(peer: String, limit: Int): List<Newest>

    companion object {
        const val TALKS = """
            SELECT c.peer, m.body AS lastBody, m.at AS lastAt, m.mine AS lastMine,
                (SELECT count(*) FROM messages u WHERE u.conversation_id = c.id AND u.id > c.read AND u.mine = 0) AS unread
            FROM conversations c CROSS JOIN messages m
            WHERE m.id = (SELECT max(l.id) FROM messages l WHERE l.conversation_id = c.id)"""
        const val LINES = """
            SELECT m.id, m.mine, m.body, m.at, l.client_id FROM messages m LEFT JOIN landed l ON l.id = m.id
            WHERE m.conversation_id = (SELECT id FROM conversations WHERE peer = :peer) ORDER BY m.id DESC LIMIT :limit"""
        const val LATEST = "SELECT id FROM messages WHERE conversation_id = (SELECT id FROM conversations WHERE peer = :peer) AND mine = 0 ORDER BY id DESC LIMIT 1"
    }
}

@Database(entities = [Conversation::class, StoredMessage::class, Landed::class, State::class], version = 1)
abstract class Messages : RoomDatabase() { abstract fun talks(): TalksDao }

/** `place` is the order they were written in, which the clock may not know. */
@Entity(tableName = "outbox", indices = [Index("client_id", unique = true)])
data class Outgoing(@PrimaryKey(autoGenerate = true) val place: Long, @ColumnInfo(name = "client_id") val clientId: String, val peer: String, val body: String, val at: Long, val failed: String?)

@Dao
interface OutboxDao {
    @Insert suspend fun add(m: Outgoing)
    @Query("SELECT * FROM outbox ORDER BY place") suspend fun all(): List<Outgoing>
    @Query("SELECT * FROM outbox WHERE client_id = :clientId") suspend fun find(clientId: String): Outgoing?
    @Query("UPDATE outbox SET failed = :code WHERE client_id = :clientId") suspend fun refuse(clientId: String, code: String)
    @Query("DELETE FROM outbox WHERE client_id = :clientId") suspend fun remove(clientId: String)
    @Query("DELETE FROM outbox WHERE client_id = :clientId AND failed IS NOT NULL") suspend fun removeRefused(clientId: String)
}

@Database(entities = [Outgoing::class], version = 1)
abstract class Outbox : RoomDatabase() { abstract fun outbox(): OutboxDao }
