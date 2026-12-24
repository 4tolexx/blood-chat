package bloodchat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class Argon2idTest {
    // Made by OpenSSL: see client-crypto/test.mjs.
    @Test fun `gives the hash that OpenSSL gives`() {
        val hash = NativeArgon2id.hash("correct horse".encodeToByteArray(), "0123456789abcdef".encodeToByteArray(), 65_536, 3)
        assertEquals("92599c67f23f1d9dce9b6f0cfb5a9b18ce110336de00799947472465edd9e49a", hash.toHexString())
    }

    @Test fun `refuses settings that Argon2id doesn't allow`() {
        for ((memory, passes) in listOf(1 to 3, 65_536 to 0, -1 to 3)) {
            assertThrows(IllegalArgumentException::class.java) { NativeArgon2id.hash(ByteArray(8), ByteArray(16), memory, passes) }
        }
    }
}
