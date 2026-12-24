package bloodchat

/** The account key, and the version the server gave it. */
class KeptKey(val key: ByteArray, val version: Long)

/** Where the phone keeps the session and the account key. It holds one account at a time. */
interface Vault {
    /** What the session's cookie holds. */
    fun session(): String?
    fun keepSession(token: String?)

    /** The account key of `username`, if that is whose key is here. */
    fun key(username: String): KeptKey?

    /** Replaces whatever key was here. */
    fun keepKey(username: String, key: KeptKey)

    /** Whose key is here. */
    fun username(): String?
    fun erase()
}
