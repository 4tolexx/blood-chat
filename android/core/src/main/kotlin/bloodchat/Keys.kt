package bloodchat

import java.security.GeneralSecurityException
import java.security.SecureRandom
import java.text.Normalizer
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.Serializable

/** The settings for new passwords, and the least we accept from the server for old ones: with less, a
    hacked server could make the login secret cheap to guess from. */
private const val MEMORY_KIB = 65_536L
private const val PASSES = 3L

/** Far more than anyone uses. A server that asks for more only wants to freeze the app. */
private const val MAX_MEMORY_KIB = 1_048_576L
private const val MAX_PASSES = 16L

/** The highest number that JavaScript, and so the web page, can count to exactly. */
private const val MAX_VERSION = (1L shl 53) - 1

private const val KEY = 32
private const val SALT = 16
private const val NONCE = 12
private const val TAG = 16

/** Without I, L, O and U, which are read as 1 and 0, or turn into words. */
private const val LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

/** The server sent something that a correct one never sends, so we stopped. */
class BadServer(why: String) : Exception(why)

// The names are those of PROTOCOL.md.

/** How a password was hashed, as the server says. */
@Serializable data class PasswordSettings(val salt: String, val memory_kib: Long, val passes: Long)

/** The account key, encrypted, as the server keeps it. */
@Serializable data class SealedKey(val key_version: Long, val sealed_key: String)

/** What the server gets for a new password. */
@Serializable data class PasswordKeys(val salt: String, val memory_kib: Long, val passes: Long, val secret: String, val sealed_key: String, val by_email: EmailKeys)

/** The same password once more, for logging in with an email address. A salt of its own keeps anyone from
    seeing which username an address belongs to. */
@Serializable data class EmailKeys(val salt: String, val secret: String, val sealed_key: String)

/** What the server gets for a new recovery key. */
@Serializable data class RecoveryKeys(val secret: String, val sealed_key: String)

/** What a password or a recovery key becomes: a login secret for the server, and a key of ours that
    opens the account key and never leaves the phone. */
class Opener internal constructor(val kind: String, val secret: String, internal val unlock: ByteArray)

/**
 * The password, the recovery key and the account key, as PROTOCOL.md describes them under "Keys".
 * Whatever the server sends is checked here, and nothing falls back to something weaker.
 */
class Keys(private val argon: Argon2id, private val random: SecureRandom = SecureRandom()) {
    /** Turns a password into its secret and key. Slow. `settings` is what the server said for this name. */
    fun fromPassword(password: String, settings: PasswordSettings): Opener {
        val (salt, memoryKib, passes) = settings
        if (memoryKib < MEMORY_KIB || passes < PASSES) throw BadServer("weak settings")
        if (memoryKib > MAX_MEMORY_KIB || passes > MAX_PASSES) throw BadServer("absurd settings")
        // The same letters can be typed in more than one way, depending on the keyboard.
        val bytes = Normalizer.normalize(password, Normalizer.Form.NFKC).encodeToByteArray()
        return split(argon.hash(bytes, unhex(salt, SALT), memoryKib.toInt(), passes.toInt()), "password")
    }

    fun fromRecoveryKey(typed: String): Opener {
        require(isRecoveryKey(typed)) { "not a recovery key" }
        return split(tidy(typed).encodeToByteArray(), "recovery")
    }

    /** A new recovery key: 160 random bits as 8 groups of 4 letters and digits. */
    // 256 is a multiple of 32, so every letter is equally likely.
    fun newRecoveryKey(): String = bytes(32).map { LETTERS[it.toUByte().toInt() % 32] }.chunked(4) { it.joinToString("") }.joinToString("-")

    /** Whether this can be a recovery key at all. */
    fun isRecoveryKey(typed: String): Boolean = tidy(typed).let { it.length == 32 && it.all(LETTERS::contains) }

    fun newAccountKey(): ByteArray = bytes(KEY)

    /** Encrypts the account key with what `fromPassword` or `fromRecoveryKey` gave. */
    fun seal(accountKey: ByteArray, with: Opener, username: String, version: Long): String {
        val nonce = bytes(NONCE)
        return (nonce + gcm(Cipher.ENCRYPT_MODE, with, nonce, username, version).doFinal(accountKey)).toHexString()
    }

    /** The account key from what the server keeps. */
    fun unseal(answer: SealedKey, with: Opener, username: String): ByteArray {
        if (answer.key_version !in 1..MAX_VERSION) throw BadServer("no version")
        val sealed = unhex(answer.sealed_key, NONCE + KEY + TAG)
        try {
            return gcm(Cipher.DECRYPT_MODE, with, sealed.copyOf(NONCE), username, answer.key_version).doFinal(sealed, NONCE, KEY + TAG)
        } catch (_: GeneralSecurityException) {
            throw BadServer("the sealed key doesn't open")
        }
    }

    /** A new password for `username`, ready for the server. Slow. */
    fun passwordFor(password: String, accountKey: ByteArray, username: String, version: Long): PasswordKeys {
        val (salt, secret, sealed) = emailKeysFor(password, accountKey, username, version)
        return PasswordKeys(salt, MEMORY_KIB, PASSES, secret, sealed, emailKeysFor(password, accountKey, username, version))
    }

    /** One half of a password, which is all that a new email address needs. Slow. */
    fun emailKeysFor(password: String, accountKey: ByteArray, username: String, version: Long): EmailKeys {
        val salt = bytes(SALT).toHexString()
        val got = fromPassword(password, PasswordSettings(salt, MEMORY_KIB, PASSES))
        return EmailKeys(salt, got.secret, seal(accountKey, got, username, version))
    }

    /** The same for a recovery key. */
    fun recoveryFor(recoveryKey: String, accountKey: ByteArray, username: String, version: Long): RecoveryKeys {
        val got = fromRecoveryKey(recoveryKey)
        return RecoveryKeys(got.secret, seal(accountKey, got, username, version))
    }

    private fun bytes(count: Int) = ByteArray(count).also(random::nextBytes)
}

/** A recovery key, or a part of one, as someone typed it: without separators, and with lookalikes read as what we wrote. */
fun tidy(typed: String): String =
    typed.uppercase().filterNot { it.isWhitespace() || it in "-–—" }.replace('O', '0').replace('I', '1').replace('L', '1')

/** RFC 5869, which Android itself has only since version 15. */
fun hkdfSha256(secret: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
    fun hmac(key: ByteArray, vararg parts: ByteArray) = Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key, "HmacSHA256"))
        parts.forEach(::update)
        doFinal()
    }
    val extracted = hmac(if (salt.isEmpty()) ByteArray(32) else salt, secret)
    var out = ByteArray(0)
    var block = ByteArray(0)
    var n = 1
    while (out.size < length) {
        block = hmac(extracted, block, info, byteArrayOf(n++.toByte()))
        out += block
    }
    return out.copyOf(length)
}

private fun split(from: ByteArray, kind: String): Opener {
    fun key(use: String) = hkdfSha256(from, ByteArray(0), "blood-chat v1 $kind $use".encodeToByteArray(), KEY)
    return Opener(kind, key("login").toHexString(), key("unlock"))
}

/** Binds a sealed key to what it is for, whose it is and which version, so the server can't swap it. */
private fun gcm(mode: Int, with: Opener, nonce: ByteArray, username: String, version: Long) = Cipher.getInstance("AES/GCM/NoPadding").apply {
    init(mode, SecretKeySpec(with.unlock, "AES"), GCMParameterSpec(TAG * 8, nonce))
    updateAAD("blood-chat v1 account key|${with.kind}|$username|$version".encodeToByteArray())
}

private fun unhex(s: String, length: Int): ByteArray {
    if (s.length != length * 2 || !s.all { it in '0'..'9' || it in 'a'..'f' }) throw BadServer("wrong bytes")
    return s.hexToByteArray()
}
