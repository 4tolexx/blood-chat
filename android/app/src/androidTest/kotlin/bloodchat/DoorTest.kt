package bloodchat

import android.util.Log
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

private const val PASSWORD = "correct horse battery"

/** Getting in, as a person does it, against the real server. */
@RunWith(AndroidJUnit4::class)
class DoorTest : ScreenTest() {
    private val name = someName()

    @Before fun open() { launch(); see("Blood chat") }

    private fun shownKey(): String {
        see("Your recovery key")
        press("Show the key")
        return keyOnScreen()
    }

    private fun confirm(key: String) {
        type("Type its last 4 characters, to show that you have it", key.takeLast(4).lowercase())
        press("I have saved it")
    }

    private fun startSignUp(name: String = this.name) {
        press("Create an account")
        type("Username", name)
        type("Password", PASSWORD)
        press("Create account")
        see("Your recovery key")
    }

    private fun signUp(): String { startSignUp(); return shownKey().also { confirm(it); see("Account") } }

    private fun logIn(password: String) {
        type("Username", name)
        type("Password", password)
        press("Log in")
    }

    @Test fun opensWithoutTheKeyboard() {
        // Long enough for a keyboard that nobody asked for.
        Thread.sleep(1_000)
        assertFalse(keyboard())
    }

    @Test fun signsUpLogsOutAndLogsIn() {
        signUp()
        see(name)
        logOut()
        see("New here?")
        assertNull(app.vault.session())
        logIn("not the password")
        see("That username and password don’t match.")
        logIn(PASSWORD)
        see("Account")
        assertEquals(name, app.vault.username())
    }

    @Test fun staysLoggedInAcrossARestart() {
        signUp()
        activity.close()
        runBlocking { app.look() }
        launch()
        see("Account")
    }

    @Test fun recoversWithTheKeyThatWasShown() {
        val key = signUp()
        logOut()
        see("New here?")
        press("Forgot your password?")
        type("Username", name)
        type("Recovery key", key.lowercase().replace("-", " "))
        type("New password", "a much newer password")
        press("Set new password")
        val fresh = shownKey()
        assertNotEquals(key, fresh)
        confirm(fresh)
        see("Account")
        logOut()
        see("New here?")
        logIn("a much newer password")
        see("Account")
    }

    @Test fun aWronglyCopiedKeyGoesNoFurther() {
        startSignUp()
        val key = shownKey()
        confirm(if (key.endsWith("0000")) "1111" else "0000")
        see("Those aren’t the last 4 characters of the key above.")
        assertNull(app.vault.session())
        press("Cancel")
        see("Already have an account?")
        assertNull(app.vault.session())
    }

    @Test fun turningThePhoneKeepsTheSameKey() {
        startSignUp()
        val key = shownKey()
        activity.recreate()
        see("Your recovery key")
        assertNull(app.vault.session())
        press("Show the key")
        assertEquals(key, keyOnScreen())
        confirm(key)
        see("Account")
    }

    @Test fun anAppThatEndsWhileTheKeyIsShownLeavesNoAccount() {
        startSignUp()
        activity.close()
        launch(); see("Blood chat")
        assertNull(app.vault.session())
        // The name is still free, so nothing was made.
        runBlocking { assertNotNull(app.account.signUp(name, PASSWORD) { true }) }
    }

    @Test fun twoQuickTapsMakeOneAccount() {
        startSignUp()
        val key = shownKey()
        type("Type its last 4 characters, to show that you have it", key.takeLast(4))
        still("I have saved it")
        screen.onNodeWithText("I have saved it").performTouchInput { click(); click() }
        see("Account")
        assertEquals(name, app.vault.username())
        gone("That username is taken. Choose another.")
    }

    @Test fun saysWhatIsWrongWithoutAskingTheServer() {
        press("Create an account")
        type("Username", name)
        see("At least 8 characters, and any will do. A few unrelated words are easy to remember.")
        type("Password", "passwor")
        see("1 more character.")
        press("Create account")
        see("Use at least 8 characters for the password. A few unrelated words are easy to remember.")
        type("Password", "Password2026!")
        see("Too easy to guess. Choose another.")
        press("Create account")
        see("That password is one of the first that others would try. Choose another. A few unrelated words are easy to remember.")
        type("Password", PASSWORD)
        see("✓ Long enough.")
        screen.onNode(hasTestTag("busy")).assertDoesNotExist()
    }

    @Test fun changesThePasswordAndTheRecoveryKey() {
        val key = signUp()
        press("Account")
        press("Change password")
        type("Current password", "not the password")
        type("New password", "a much newer password")
        press("Save new password")
        see("That isn’t your current password.")
        type("Current password", PASSWORD)
        press("Save new password")
        see("Your password is changed. You are logged out everywhere else.")

        press("Make a new recovery key")
        type("Current password", "a much newer password")
        press("Make the key")
        val fresh = shownKey()
        assertNotEquals(key, fresh)
        confirm(fresh)
        see("Your new recovery key works from now on.")

        // Both old ways in are closed, and both new ones open. From another phone, because this one has used up its guesses.
        val other = Person(name).account
        runBlocking {
            fun refused(code: String, work: suspend () -> Unit) = try { runBlocking { work() }; throw AssertionError("expected $code") } catch (e: Refused) { assertEquals(code, e.code) }
            refused("wrong_login") { other.logIn(name, PASSWORD) }
            refused("wrong_recovery") { other.recover(name, key, PASSWORD) { true } }
            other.logIn(name, "a much newer password")
            assertNotNull(other.recover(name, fresh, PASSWORD) { true })
        }
    }

    private fun logOut() { press("Account"); press("Log out") }
}
