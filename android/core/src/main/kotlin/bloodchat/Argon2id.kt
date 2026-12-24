package bloodchat

/** Turns a password into 32 bytes, slowly and with much memory, so that guessing is expensive. */
fun interface Argon2id {
    fun hash(password: ByteArray, salt: ByteArray, memoryKib: Int, passes: Int): ByteArray
}

/** The Rust code in `client-crypto`, which the web page uses as well. */
object NativeArgon2id : Argon2id {
    init { System.loadLibrary("client_crypto") }

    override fun hash(password: ByteArray, salt: ByteArray, memoryKib: Int, passes: Int): ByteArray =
        requireNotNull(argon2id(password, salt, memoryKib, passes)) { "Argon2id doesn't allow these settings" }

    private external fun argon2id(password: ByteArray, salt: ByteArray, memoryKib: Int, passes: Int): ByteArray?
}
