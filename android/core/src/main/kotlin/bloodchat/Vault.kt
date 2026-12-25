package bloodchat

import java.io.IOException

/** The account key, and the version the server gave it. */
class KeptKey(val key: ByteArray, val version: Long)

/** The phone couldn't store what it should keep. An `IOException`, because OkHttp ends the app for any other. */
class NotKept(cause: Throwable? = null) : IOException("not kept", cause)

/** Where the phone keeps the session and the account key. It holds one account at a time.
    Keeping something fails with `NotKept` and nothing else, and then what was here before still counts.
    Reading and forgetting never fail. */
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
