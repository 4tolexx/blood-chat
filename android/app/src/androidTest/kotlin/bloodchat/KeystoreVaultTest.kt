package bloodchat

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.security.KeyStore
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class KeystoreVaultTest {
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val file = File(context.noBackupFilesDir, "test-vault")
    private val key = ByteArray(32) { it.toByte() }

    /** Another instance reads from the disk, as after a restart. */
    private fun vault() = KeystoreVault(context, "test-vault")

    @Before @After fun clean() = vault().erase()

    private fun fill() = vault().run { keepSession("the-cookie"); keepKey("ada", KeptKey(key, 7)) }

    @Test fun keepsWhatItGotAcrossARestart() {
        fill()
        val again = vault()
        assertEquals("the-cookie", again.session())
        assertEquals("ada", again.username())
        assertArrayEquals(key, again.key("ada")!!.key)
        assertEquals(7, again.key("ada")!!.version)
        assertNull(again.key("bob"))
    }

    @Test fun losingTheSessionKeepsTheKey() {
        fill()
        vault().keepSession(null)
        assertNull(vault().session())
        assertNotNull(vault().key("ada"))
    }

    @Test fun theFileHoldsNothingInTheClear() {
        fill()
        val bytes = file.readBytes()
        val text = String(bytes, Charsets.ISO_8859_1)
        for (secret in listOf("the-cookie", "ada", String(key, Charsets.ISO_8859_1), key.toHexString())) assertFalse(secret, secret in text)
        vault().keepSession("the-cookie")
        assertFalse("each write is encrypted anew", bytes.contentEquals(file.readBytes()))
    }

    @Test fun aLostKeyInTheKeystoreMeansLoggedOut() {
        fill()
        KeyStore.getInstance("AndroidKeyStore").run { load(null); deleteEntry("test-vault") }
        val after = vault()
        assertNull(after.session()); assertNull(after.username()); assertNull(after.key("ada"))
        fill()
        assertEquals("the-cookie", vault().session())
    }

    @Test fun aDamagedFileMeansLoggedOut() {
        for (damage in listOf<(ByteArray) -> ByteArray>({ ByteArray(0) }, { it.copyOf(20) }, { b -> b.also { it[30] = (it[30].toInt() xor 1).toByte() } })) {
            fill()
            file.writeBytes(damage(file.readBytes()))
            assertNull(vault().session()); assertNull(vault().username())
        }
    }

    @Test fun erasingLeavesNothing() {
        fill()
        vault().erase()
        assertFalse(file.exists())
        assertNull(vault().session()); assertNull(vault().username())
        assertTrue(KeyStore.getInstance("AndroidKeyStore").run { load(null); !containsAlias("test-vault") })
    }
}
