package bloodchat

import java.io.File
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** The recipe in PROTOCOL.md under "Keys". The same tests as in client-crypto/test.mjs. */
class KeysTest {
    private val keys = Keys(NativeArgon2id)
    private val settings = PasswordSettings("0123456789abcdef".encodeToByteArray().toHexString(), 65_536, 3)
    // Made by OpenSSL: see client-crypto/test.mjs.
    private val hash = "92599c67f23f1d9dce9b6f0cfb5a9b18ce110336de00799947472465edd9e49a".hexToByteArray()
    private val written = "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ"

    private fun derive(from: ByteArray, info: String) = hkdfSha256(from, ByteArray(0), info.encodeToByteArray(), 32)

    /** Opens a sealed key by hand, so that `unseal` isn't judged by its own `seal`. */
    private fun openBySelf(unlock: ByteArray, sealed: String, label: String): ByteArray {
        val bytes = sealed.hexToByteArray()
        assertEquals(60, bytes.size)
        return Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.DECRYPT_MODE, SecretKeySpec(unlock, "AES"), GCMParameterSpec(128, bytes, 0, 12))
            updateAAD(label.encodeToByteArray())
            doFinal(bytes, 12, 48)
        }
    }

    private fun lies(about: String, work: () -> Unit) {
        val e = assertThrows(BadServer::class.java) { work() }
        assertTrue("$about: ${e.message}", e.message!!.contains(about))
    }

    @Test fun `HKDF gives what RFC 5869 says`() {
        val first = hkdfSha256("0b".repeat(22).hexToByteArray(), "000102030405060708090a0b0c".hexToByteArray(), "f0f1f2f3f4f5f6f7f8f9".hexToByteArray(), 42)
        assertEquals("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865", first.toHexString())
        val third = hkdfSha256("0b".repeat(22).hexToByteArray(), ByteArray(0), ByteArray(0), 42)
        assertEquals("8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8", third.toHexString())
    }

    @Test fun `a password becomes what PROTOCOL_md says`() {
        val got = keys.fromPassword("correct horse", settings)
        assertEquals(derive(hash, "blood-chat v1 password login").toHexString(), got.secret)
        val key = keys.newAccountKey()
        val unlock = derive(hash, "blood-chat v1 password unlock")
        assertArrayEquals(key, openBySelf(unlock, keys.seal(key, got, "ada", 7), "blood-chat v1 account key|password|ada|7"))
        assertNotEquals(got.secret, unlock.toHexString())
    }

    @Test fun `a recovery key becomes what PROTOCOL_md says`() {
        val got = keys.fromRecoveryKey(written)
        val from = "0123456789ABCDEFGHJKMNPQRSTVWXYZ".encodeToByteArray()
        assertEquals(derive(from, "blood-chat v1 recovery login").toHexString(), got.secret)
        val key = keys.newAccountKey()
        assertArrayEquals(key, openBySelf(derive(from, "blood-chat v1 recovery unlock"), keys.seal(key, got, "ada", 1), "blood-chat v1 account key|recovery|ada|1"))
    }

    @Test fun `the vectors in PROTOCOL_md are true`() {
        val protocol = File("../../PROTOCOL.md").readText()
        assertTrue("password", protocol.contains(keys.fromPassword("correct horse", settings).secret))
        assertTrue("recovery key", protocol.contains(keys.fromRecoveryKey(written).secret))
    }

    @Test fun `the same password typed on another keyboard is the same`() {
        assertEquals(keys.fromPassword("caf\u00e9 au lait", settings).secret, keys.fromPassword("cafe\u0301 au lait", settings).secret)
    }

    @Test fun `recovery keys are random`() {
        val made = List(2000) { keys.newRecoveryKey() }
        assertEquals(2000, made.toSet().size)
        for (k in made) assertTrue(k, Regex("([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}").matches(k))
        // 64,000 letters, so 2,000 of each, give or take 45.
        val seen = made.joinToString("").replace("-", "").groupingBy { it }.eachCount()
        assertEquals(32, seen.size)
        for ((c, n) in seen) assertTrue("$c came $n times", n in 1700..2300)
    }

    @Test fun `recovery keys forgive how they are typed`() {
        val want = keys.fromRecoveryKey("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXY1").secret
        for (typed in listOf("o123 4567 89ab cdef ghjk mnpq rstv wxyl", " O1234567 89ABCDEF\nGHJKMNPQ–RSTVWXYi ")) {
            assertEquals(want, keys.fromRecoveryKey(typed).secret)
        }
        for (typed in listOf("", "0123", "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYU", "$written-0")) assertFalse(typed, keys.isRecoveryKey(typed))
    }

    @Test fun `a new password uses a new salt and settings we would accept`() {
        val key = keys.newAccountKey()
        val (a, b) = List(2) { keys.passwordFor("correct horse", key, "ada", 1) }
        // The half for the address opens the same key, and has nothing in common with the other one.
        val half = a.by_email
        assertNotEquals(a.salt, half.salt); assertNotEquals(a.secret, half.secret)
        val other = keys.fromPassword("correct horse", PasswordSettings(half.salt, a.memory_kib, a.passes))
        assertEquals(half.secret, other.secret)
        assertArrayEquals(key, keys.unseal(SealedKey(1, half.sealed_key), other, "ada"))
        assertNotEquals(a.salt, b.salt); assertNotEquals(a.secret, b.secret); assertNotEquals(a.sealed_key, b.sealed_key)
        assertEquals(65_536L to 3L, a.memory_kib to a.passes)
        val opener = keys.fromPassword("correct horse", PasswordSettings(a.salt, a.memory_kib, a.passes))
        assertEquals(a.secret, opener.secret)
        assertArrayEquals(key, keys.unseal(SealedKey(1, a.sealed_key), opener, "ada"))
    }

    @Test fun `a new recovery key opens the account key`() {
        val key = keys.newAccountKey()
        val typed = keys.newRecoveryKey()
        val made = keys.recoveryFor(typed, key, "ada", 3)
        val opener = keys.fromRecoveryKey(typed.lowercase())
        assertEquals(made.secret, opener.secret)
        assertArrayEquals(key, keys.unseal(SealedKey(3, made.sealed_key), opener, "ada"))
    }

    @Test fun `a lying server gets nothing`() {
        for ((memory, passes) in listOf(65_535L to 3L, 8L to 3L, 65_536L to 2L, 65_536L to 0L, -1L to 3L)) {
            lies("weak") { keys.fromPassword("correct horse", settings.copy(memory_kib = memory, passes = passes)) }
        }
        for ((memory, passes) in listOf((1L shl 32) + 65_536 to 3L, 1_048_577L to 3L, 65_536L to 17L, 65_536L to 1_000_000_000L)) {
            lies("absurd") { keys.fromPassword("correct horse", settings.copy(memory_kib = memory, passes = passes)) }
        }
        for (salt in listOf("", "00", "zz".repeat(16), "AB".repeat(16), "00".repeat(17))) {
            lies("wrong bytes") { keys.fromPassword("correct horse", settings.copy(salt = salt)) }
        }
    }

    @Test fun `a sealed key that was swapped or altered doesn't open`() {
        val key = keys.newAccountKey()
        val mine = keys.fromPassword("correct horse", settings)
        val other = keys.fromRecoveryKey(keys.newRecoveryKey())
        val sealed = keys.seal(key, mine, "ada", 2)
        assertArrayEquals(key, keys.unseal(SealedKey(2, sealed), mine, "ada"))
        lies("doesn't open") { keys.unseal(SealedKey(2, sealed), mine, "bob") }
        lies("doesn't open") { keys.unseal(SealedKey(3, sealed), mine, "ada") }
        lies("doesn't open") { keys.unseal(SealedKey(2, sealed), other, "ada") }
        for (at in 0 until 60) {
            val altered = sealed.hexToByteArray().also { it[at] = (it[at].toInt() xor 1).toByte() }.toHexString()
            lies("doesn't open") { keys.unseal(SealedKey(2, altered), mine, "ada") }
        }
        for (bad in listOf("", sealed.dropLast(2), sealed + "00", sealed.uppercase().replaceFirstChar { 'g' })) lies("wrong bytes") { keys.unseal(SealedKey(2, bad), mine, "ada") }
        for (version in listOf(0L, -1L, 1L shl 53)) lies("no version") { keys.unseal(SealedKey(version, sealed), mine, "ada") }
    }
}
