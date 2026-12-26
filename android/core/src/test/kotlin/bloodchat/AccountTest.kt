package bloodchat

import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.ClassRule
import org.junit.Test

/** Accounts against the real server, with the page's own code as the other client. */
class AccountTest {
    companion object {
        @ClassRule @JvmField val real = RealServer()
        const val PASSWORD = "correct horse battery"
    }

    /** One phone. */
    private class Phone(url: HttpUrl = real.url) {
        val vault = MemoryVault()
        val server = Server(url, vault, someone())
        val account = Account(server, Keys(NativeArgon2id), vault)
        var shown: String? = null
        val writeDown: suspend (String) -> Boolean = { shown = it; true }
        suspend fun signUp(name: String, password: String = PASSWORD) = account.signUp(name, password, showKey = writeDown)
        fun key(name: String) = vault.key(name)!!.key.toHexString()
    }

    private suspend fun refused(code: String, work: suspend () -> Unit) {
        try { work() } catch (e: Refused) { return assertEquals(code, e.code) }
        fail("expected $code")
    }

    @Test fun `signing up, logging out and logging in keeps the account key`() = runBlocking {
        val phone = Phone()
        val name = someName()
        assertEquals(name, phone.signUp(name)!!.username)
        val key = phone.key(name)
        assertEquals(name, phone.server.me()!!.username)
        assertEquals(name, phone.vault.username())

        phone.account.logOut()
        assertNull(phone.vault.session()); assertNull(phone.vault.username()); assertNull(phone.vault.key(name))
        assertNull(phone.server.me())

        assertEquals(name, phone.account.logIn(name, PASSWORD).username)
        assertEquals(key, phone.key(name))
    }

    @Test fun `an account made here opens in the page`() = runBlocking {
        val phone = Phone()
        val name = someName()
        phone.signUp(name)
        assertEquals(phone.key(name), real.otherClient("login", name, PASSWORD).single())
        val (key, recovery) = real.otherClient("recover", name, phone.shown!!, "a much newer password")
        assertEquals(phone.key(name), key)
        // The page changed both ways in, and the phone can use both.
        val other = Phone()
        other.account.logIn(name, "a much newer password")
        assertEquals(key, other.key(name))
        assertEquals(name, other.account.recover(name, recovery, PASSWORD, other.writeDown)!!.username)
        assertEquals(key, other.key(name))
    }

    @Test fun `an account made in the page opens here`() = runBlocking {
        val name = someName()
        val (key, recovery) = real.otherClient("signup", name, PASSWORD)
        val phone = Phone()
        phone.account.logIn(name, PASSWORD)
        assertEquals(key, phone.key(name))

        val other = Phone()
        other.account.recover(name, recovery.lowercase().replace("-", " "), "a much newer password", other.writeDown)
        assertEquals(key, other.key(name))
        assertNotEquals(recovery, other.shown)
        assertEquals(key, real.otherClient("login", name, "a much newer password").single())
        assertEquals(key, real.otherClient("recover", name, other.shown!!, PASSWORD).first())
        assertNull("the older session is over", phone.server.me())
    }

    @Test fun `someone who doesn't save the recovery key gets no account`() = runBlocking {
        val phone = Phone()
        val name = someName()
        assertNull(phone.account.signUp(name, PASSWORD) { false })
        assertNull(phone.vault.session()); assertNull(phone.vault.username())
        refused("wrong_login") { Phone().account.logIn(name, PASSWORD) }
        assertEquals(name, phone.signUp(name)!!.username)
    }

    @Test fun `a recovery that isn't finished changes nothing`() = runBlocking {
        val phone = Phone()
        val name = someName()
        phone.signUp(name)
        assertNull(Phone().account.recover(name, phone.shown!!, "a much newer password") { false })
        assertEquals(phone.key(name), real.otherClient("login", name, PASSWORD).single())
        assertEquals(name, phone.server.me()!!.username)
    }

    @Test fun `a changed password ends the other sessions and the old password`() = runBlocking {
        val (phone, other) = Phone() to Phone()
        val name = someName()
        phone.signUp(name)
        other.account.logIn(name, PASSWORD)
        refused("wrong_login") { phone.account.changePassword("not the password", "a much newer password") }
        phone.account.changePassword(PASSWORD, "a much newer password")
        assertEquals(name, phone.server.me()!!.username)
        assertNull(other.server.me())
        refused("wrong_login") { other.account.logIn(name, PASSWORD) }
        other.account.logIn(name, "a much newer password")
        assertEquals(phone.key(name), other.key(name))
    }

    @Test fun `a new recovery key replaces the old one, once it is saved`() = runBlocking {
        val phone = Phone()
        val name = someName()
        phone.signUp(name)
        val old = phone.shown!!
        assertFalse(phone.account.changeRecovery(PASSWORD) { false })
        assertTrue(phone.account.changeRecovery(PASSWORD, phone.writeDown))
        refused("wrong_recovery") { Phone().account.recover(name, old, PASSWORD) { true } }
        assertEquals(phone.key(name), real.otherClient("recover", name, phone.shown!!, PASSWORD).first())
    }

    @Test fun `names are kept in small letters`() = runBlocking {
        val phone = Phone()
        val name = someName()
        phone.signUp(" ${name.uppercase()} ")
        assertEquals(name, phone.vault.username())
        assertEquals(phone.key(name), real.otherClient("login", name, PASSWORD).single())
        assertEquals(name, Phone().account.logIn("$name ", PASSWORD).username)
    }

    @Test fun `what we can check ourselves never reaches the server`() = runBlocking {
        val nowhere = Phone("http://localhost:1".toHttpUrl())
        refused("short_password") { nowhere.signUp(someName(), "seven77") }
        // Seven characters, though 14 for Java.
        refused("short_password") { nowhere.signUp(someName(), "\uD83E\uDE78".repeat(7)) }
        refused("short_password") { nowhere.account.recover(someName(), "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ", "seven77") { true } }
        refused("common_password") { nowhere.signUp(someName(), "Password2026!") }
        refused("common_password") { nowhere.signUp("Longer_name", "longer_name1") }
        refused("bad_recovery_key") { nowhere.account.recover(someName(), "0123", PASSWORD) { true } }
        refused("offline") { nowhere.signUp(someName()) }
        refused("offline") { nowhere.server.me() }
    }

    @Test fun `a taken or impossible name says so`() = runBlocking {
        val name = someName()
        Phone().signUp(name)
        refused("username_taken") { Phone().signUp(name) }
        refused("bad_username") { Phone().signUp("a!") }
    }

    @Test fun `another account replaces the one before`() = runBlocking {
        val phone = Phone()
        val (first, second) = someName() to someName()
        phone.signUp(first)
        val token = phone.vault.session()
        phone.signUp(second)
        assertNotEquals(token, phone.vault.session())
        assertEquals(second, phone.server.me()!!.username)
        assertEquals(second, phone.vault.username())
        assertNull(phone.vault.key(first))
    }
}
