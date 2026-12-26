package bloodchat

import androidx.test.ext.junit.runners.AndroidJUnit4
import java.net.URL
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

private const val PASSWORD = "correct horse battery"

/** Signing up on a server that sends email, and so wants an address. */
@RunWith(AndroidJUnit4::class)
class ConfirmTest : ScreenTest() {
    private val name = someName()

    @Before fun open() { Network.withEmail = true; launch(); seeField("Username or email") }

    private fun signUp(email: String) {
        press("Create an account")
        see("We send a link there to confirm it. Nobody else sees your address.")
        type("Username", name)
        type("Email address", email)
        type("Password", PASSWORD)
        press("Create account")
    }

    private fun saveKey() {
        see("Your recovery key")
        type("Type its last 4 characters, to show that you have it", shownKey.takeLast(4))
        press("I have saved it")
    }
    private val shownKey get(): String { press("Show the key"); return keyOnScreen() }

    private fun inbox(email: String) = see("We sent an email to $email. Open the link in it to confirm your address, and you can start. No email? Check the spam folder. An account that stays unconfirmed for 7 days is deleted.")

    /** Opens the next link to `email` as a browser would, on another device. */
    private fun follow(email: String) = runBlocking {
        val token = URL("http://localhost:$LINKS/$email").readText()
        val answer = app.server.ask("email/confirm", """{"token":"$token"}""")
        assertTrue(answer, name in answer)
    }

    @Test fun theAppWaitsAtTheInboxAndGoesOnByItself() {
        signUp("ada at home")
        see("That isn’t an email address we can use. Check how it is written.")
        type("Email address", "$name@exmaple.org")
        press("Create account")
        saveKey()
        inbox("$name@exmaple.org")
        assertFalse(there("Account"))

        // Starting the app again leads back here.
        activity.close()
        startAgain()
        inbox("$name@exmaple.org")

        press("Wrong address? Change it")
        type("Email address", "$name@example.org")
        type("Your password", "not the password")
        press("Send me a link")
        see("That isn’t your password.")
        type("Your password", PASSWORD)
        press("Send me a link")
        inbox("$name@example.org")
        follow("$name@example.org")
        see("Account")
        see(name)

        press("Account"); press("Log out")
        see("New here?")
        type("Username or email", "$name@example.org")
        type("Password", PASSWORD)
        press("Log in")
        see("Account")
        assertEquals(name, app.vault.username())
    }

    @Test fun someoneAtTheInboxCanLeave() {
        signUp("$name@example.org")
        saveKey()
        inbox("$name@example.org")
        press("Send another link")
        see("Another link is on its way. The one before still works, too.")
        press("Log out")
        see("New here?")
        assertNull(app.vault.session()); assertNull(app.vault.username())
    }

    /** As if the app had been ended: nobody remembers what the server said. */
    private fun startAgain() {
        val (token, key) = app.vault.session()!! to app.vault.key(name)!!
        runBlocking { app.vault.erase(); app.look(); app.vault.keepKey(name, key); app.vault.keepSession(token); app.look() }
        launch()
    }
}
