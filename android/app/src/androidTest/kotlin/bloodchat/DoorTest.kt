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
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

private const val PASSWORD = "correct horse"

/** Getting in, as a person does it, against the real server. */
@RunWith(AndroidJUnit4::class)
class DoorTest {
    @get:Rule val screen = createEmptyComposeRule()
    private lateinit var activity: ActivityScenario<MainActivity>
    private val name = someName()

    @Before fun open() { app.vault.erase(); app.look(); launch() }
    @After fun close() { activity.close(); app.vault.erase() }

    private fun launch() { activity = ActivityScenario.launch(MainActivity::class.java); see("Blood chat") }

    private fun there(text: String) = screen.onAllNodes(hasText(text)).fetchSemanticsNodes().isNotEmpty()
    private fun see(text: String) = await("“$text” is on the screen") { there(text) }
    private fun gone(text: String) = await("“$text” is gone") { !there(text) }

    /** Waits, and when it was for nothing says what was on the screen instead. */
    private fun await(what: String, condition: () -> Boolean) = try { screen.waitUntil(what, 15_000, condition) } catch (e: ComposeTimeoutException) {
        val texts = screen.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Text)).fetchSemanticsNodes().map { it.config[SemanticsProperties.Text].joinToString("") }
        throw AssertionError("Waited in vain until $what. On the screen: $texts", e)
    }
    private fun field(label: String): SemanticsNodeInteraction = screen.onNode(hasSetTextAction() and hasContentDescription(label))
    /** Taps the field first, as a person does. Android 16 sometimes loses the request for the keyboard: see "Not
        verified yet" in NOTES.md. That is logged and doesn't fail the test, which is about something else. */
    private fun type(label: String, text: String) {
        field(label).performScrollTo()
        field(label).performClick()
        try { screen.waitUntil("the keyboard is open", 3_000) { keyboard() } } catch (_: ComposeTimeoutException) { Log.w("DoorTest", "No keyboard came for “$label”") }
        field(label).performTextReplacement(text)
    }

    private fun keyboard(): Boolean {
        var open = false
        activity.onActivity { open = ViewCompat.getRootWindowInsets(it.window.decorView)!!.isVisible(WindowInsetsCompat.Type.ime()) }
        return open
    }
    private fun press(text: String) { still(text); screen.onNodeWithText(text).performClick() }

    /** The keyboard moves the page when it comes and goes. A person taps what they see, so wait until it stands still. */
    private fun still(text: String) {
        val node = screen.onNodeWithText(text)
        var last: Rect? = null
        var same = 0
        await("“$text” stands still") {
            node.performScrollTo()
            val now = node.fetchSemanticsNode().boundsInWindow
            same = if (now == last && !now.isEmpty) same + 1 else 0
            last = now
            Thread.sleep(50)
            same >= 4
        }
    }

    private fun keyOnScreen() = screen.onNodeWithTag("recovery key").fetchSemanticsNode().config[SemanticsProperties.ContentDescription].single()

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

    private fun signUp(): String { startSignUp(); return shownKey().also { confirm(it); see("Log out") } }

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
        press("Log out")
        see("New here?")
        assertNull(app.vault.session())
        logIn("not the password")
        see("That username and password don’t match.")
        logIn(PASSWORD)
        see("Log out")
        assertEquals(name, app.vault.username())
    }

    @Test fun staysLoggedInAcrossARestart() {
        signUp()
        activity.close()
        app.look()
        launch0()
        see("Log out")
    }

    @Test fun recoversWithTheKeyThatWasShown() {
        val key = signUp()
        press("Log out")
        see("New here?")
        press("Forgot your password?")
        type("Username", name)
        type("Recovery key", key.lowercase().replace("-", " "))
        type("New password", "a new password")
        press("Set new password")
        val fresh = shownKey()
        assertNotEquals(key, fresh)
        confirm(fresh)
        see("Log out")
        press("Log out")
        see("New here?")
        logIn("a new password")
        see("Log out")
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
        see("Log out")
    }

    @Test fun anAppThatEndsWhileTheKeyIsShownLeavesNoAccount() {
        startSignUp()
        activity.close()
        launch()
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
        see("Log out")
        assertEquals(name, app.vault.username())
        gone("That username is taken. Choose another.")
    }

    @Test fun saysWhatIsWrongWithoutAskingTheServer() {
        press("Create an account")
        type("Username", name)
        type("Password", "1234567")
        press("Create account")
        see("Use at least 8 characters for the password.")
        screen.onNode(hasTestTag("busy")).assertDoesNotExist()
    }

    @Test fun changesThePasswordAndTheRecoveryKey() {
        val key = signUp()
        press("Change password")
        type("Current password", "not the password")
        type("New password", "a new password")
        press("Save new password")
        see("That isn’t your current password.")
        type("Current password", PASSWORD)
        press("Save new password")
        see("Your password is changed. You are logged out everywhere else.")

        press("Make a new recovery key")
        type("Current password", "a new password")
        press("Make the key")
        val fresh = shownKey()
        assertNotEquals(key, fresh)
        confirm(fresh)
        see("Your new recovery key works from now on.")

        // Both old ways in are closed, and both new ones open.
        runBlocking {
            fun refused(code: String, work: suspend () -> Unit) = try { runBlocking { work() }; throw AssertionError("expected $code") } catch (e: Refused) { assertEquals(code, e.code) }
            refused("wrong_login") { app.account.logIn(name, PASSWORD) }
            refused("wrong_recovery") { app.account.recover(name, key, PASSWORD) { true } }
            app.account.logIn(name, "a new password")
            assertNotNull(app.account.recover(name, fresh, PASSWORD) { true })
        }
    }

    private fun launch0() { activity = ActivityScenario.launch(MainActivity::class.java); activity.moveToState(Lifecycle.State.RESUMED) }
}
