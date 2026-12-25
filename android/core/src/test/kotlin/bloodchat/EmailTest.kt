package bloodchat

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.ClassRule
import org.junit.Test

private const val PASSWORD = "correct horse battery"

/** Accounts on a real server that sends email. */
class EmailTest {
    companion object {
        private val inbox = Inbox()
        @ClassRule @JvmField val real = RealServer(inbox)
    }

    private class Phone {
        val vault = MemoryVault()
        val server = Server(real.url, vault, someone())
        val account = Account(server, Keys(NativeArgon2id), vault)
        fun key(name: String) = vault.key(name)!!.key.toHexString()
        /** What a tap on "Confirm my address" does in the browser that a link opens. */
        suspend fun confirm(token: String) = server.ask("email/confirm", """{"token":"$token"}""")
    }

    private suspend fun refused(code: String, work: suspend () -> Unit) {
        try { work() } catch (e: Refused) { return assertEquals(code, e.code) }
        fail("expected $code")
    }

    @Test fun `an address is needed, and until it is confirmed the server lets nobody chat`() = runBlocking {
        val phone = Phone()
        val name = someName()
        assertTrue(phone.server.sendsEmail())
        var shown = 0
        for ((email, code) in listOf("" to "email_required", " " to "email_required", "ada at home" to "bad_email")) refused(code) { phone.account.signUp(name, PASSWORD, email) { shown++; true } }
        assertEquals("a recovery key was shown for nothing", 0, shown)
        refused("email_required") { phone.account.signUp(name, PASSWORD) { true } }

        assertTrue(phone.account.signUp(name, PASSWORD, " $name@Example.org ") { true }!!.must_confirm)
        assertTrue(phone.server.me()!!.must_confirm)
        assertEquals(Addresses("", "$name@example.org"), phone.server.addresses())
        val life = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        var told = 0
        val chat = Chat(name, MemoryStore(), OkHttpConnector(phone.server), life, ended = { fail("the session ended") }, unconfirmed = { told++ })
        suspend fun until(condition: () -> Boolean) = withTimeout(10_000) { while (!condition()) delay(10) }
        chat.start()
        until { told > 0 }
        assertFalse(chat.state.value.connected)

        phone.confirm(inbox.link("$name@example.org", "confirm"))
        assertFalse(phone.server.me()!!.must_confirm)
        until { chat.state.value.live }
        life.cancel()
        assertEquals(Addresses("$name@example.org", ""), phone.server.addresses())
    }

    @Test fun `the address logs in with the same account key, here and in the page`() = runBlocking {
        val phone = Phone()
        val name = someName()
        val email = "$name@example.org"
        phone.account.signUp(name, PASSWORD, email) { true }
        refused("wrong_login") { Phone().account.logIn(email, PASSWORD) }
        phone.confirm(inbox.link(email, "confirm"))
        val other = Phone()
        assertEquals(name, other.account.logIn(" ${email.uppercase()}", PASSWORD).username)
        assertEquals(phone.key(name), other.key(name))
        assertEquals(phone.key(name), real.otherClient("login", email, PASSWORD).single())
        // A new password from the phone counts for the address, too.
        phone.account.changePassword(PASSWORD, "a much newer password")
        assertNull(other.server.me())
        assertEquals(name, other.account.logIn(email, "a much newer password").username)
        assertEquals(phone.key(name), real.otherClient("login", email, "a much newer password").single())
    }

    @Test fun `a mistyped address can be corrected, and a link sent again`() = runBlocking {
        val phone = Phone()
        val name = someName()
        phone.account.signUp(name, PASSWORD, "$name@exmaple.org") { true }
        val wrong = inbox.link("$name@exmaple.org", "confirm")
        refused("bad_email") { phone.account.changeEmail(PASSWORD, "ada at home") }
        refused("wrong_login") { phone.account.changeEmail("not the password", "$name@example.org") }
        phone.account.changeEmail(PASSWORD, "$name@example.org")
        val right = inbox.link("$name@example.org", "confirm")
        refused("bad_link") { phone.confirm(wrong) }
        repeat(2) { phone.account.confirmAgain(); inbox.link("$name@example.org", "confirm") }
        refused("too_many_emails") { phone.account.confirmAgain() }
        phone.confirm(right)
        assertEquals(name, Phone().account.logIn("$name@example.org", PASSWORD).username)
    }
}
