package bloodchat

/** A message the server has. `peer` is the other person, whoever wrote it. */
data class Message(val id: Long, val peer: String, val mine: Boolean, val body: String, val at: Long)

/** A message the server doesn't have yet, as far as we know. `failed` is its reason for refusing it. */
data class Unsent(val clientId: String, val peer: String, val body: String, val at: Long, val failed: String? = null)

/** Ids of messages: the last of theirs we have read, the last the server knows we have read, and the last of ours they have read. */
class Positions(val read: Long, val reported: Long, val readByPeer: Long)

/** What outlives the app. Each call is one transaction: it happens wholly or not at all. */
interface ChatStore {
    /** Everything up to this id is stored, or 0. */
    suspend fun syncedTo(): Long

    /** Stores messages and the place to sync from. Known ids are ignored, and the place never goes back. */
    suspend fun arrived(messages: List<Message>, syncedTo: Long)

    suspend fun queue(m: Unsent)

    /** What still has to be sent, oldest first. Refused messages aren't in it. */
    suspend fun outbox(): List<Unsent>

    /** The unsent message becomes a stored one, unless its id is there already. A name we don't know changes nothing. */
    suspend fun acked(clientId: String, id: Long, at: Long)

    /** The message stays, with the reason, and isn't sent again. */
    suspend fun refused(clientId: String, code: String)

    /** For each other person. Someone missing has 0 everywhere. */
    suspend fun positions(): Map<String, Positions>

    /** Moves positions forward, never back. */
    suspend fun raise(peer: String, read: Long = 0, reported: Long = 0, readByPeer: Long = 0)

    /** The highest id they sent us, or 0. */
    suspend fun latestFrom(peer: String): Long
}

/** One conversation in the list. The last message can be one that isn't sent yet. */
data class Talk(val peer: String, val lastBody: String, val lastAt: Long, val lastMine: Boolean, val unread: Int)

/** One message on the screen. */
sealed interface Line {
    val body: String
    val at: Long
    val mine: Boolean

    /** `clientId` is there when this screen may have shown the message as `Waiting` before. */
    data class Stored(val id: Long, override val body: String, override val at: Long, override val mine: Boolean, val clientId: String? = null) : Line
    data class Waiting(val clientId: String, override val body: String, override val at: Long, val failed: String?) : Line { override val mine get() = true }
}
