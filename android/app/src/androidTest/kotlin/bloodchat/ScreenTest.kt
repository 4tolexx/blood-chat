package bloodchat

import android.util.Log
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.core.app.ActivityScenario
import org.junit.After
import org.junit.Before
import org.junit.Rule

/** The app on the screen, used as a person uses it, against the real server. */
abstract class ScreenTest {
    @get:Rule val screen = createEmptyComposeRule()
    protected lateinit var activity: ActivityScenario<MainActivity>

    @Before fun unpack() = startFresh()
    @After fun putAway() { if (::activity.isInitialized) activity.close(); startFresh() }

    protected fun launch() { activity = ActivityScenario.launch(MainActivity::class.java) }

    protected fun there(text: String) = screen.onAllNodes(hasText(text)).fetchSemanticsNodes().isNotEmpty()
    protected fun see(text: String) = await("“$text” is on the screen") { there(text) }
    /** A field's label is a description, which `see` doesn't find. */
    protected fun seeField(label: String) = await("the field “$label” is on the screen") { screen.onAllNodes(hasSetTextAction() and hasContentDescription(label)).fetchSemanticsNodes().isNotEmpty() }
    protected fun gone(text: String) = await("“$text” is gone") { !there(text) }

    /** Waits, and when it was for nothing says what was on the screen instead. */
    protected fun await(what: String, condition: () -> Boolean) = try { screen.waitUntil(what, 15_000, condition) } catch (e: ComposeTimeoutException) {
        val texts = screen.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Text)).fetchSemanticsNodes().map { it.config[SemanticsProperties.Text].joinToString("") }
        throw AssertionError("Waited in vain until $what. On the screen: $texts", e)
    }
    protected fun keyOnScreen() = screen.onNodeWithTag("recovery key").fetchSemanticsNode().config[SemanticsProperties.ContentDescription].single()
    protected fun field(label: String): SemanticsNodeInteraction = screen.onNode(hasSetTextAction() and hasContentDescription(label))
    /** Taps the field first, as a person does. Android 16 sometimes loses the request for the keyboard: see "Not
        verified yet" in NOTES.md. That is logged and doesn't fail the test, which is about something else. */
    protected fun type(label: String, text: String) {
        reach(field(label))
        field(label).performClick()
        try { screen.waitUntil("the keyboard is open", 3_000) { keyboard() } } catch (_: ComposeTimeoutException) { Log.w("DoorTest", "No keyboard came for “$label”") }
        field(label).performTextReplacement(text)
    }

    /** Not everything is in something that scrolls. */
    private fun reach(node: SemanticsNodeInteraction) { try { node.performScrollTo() } catch (_: AssertionError) { } }

    protected fun keyboard(): Boolean {
        var open = false
        activity.onActivity { open = ViewCompat.getRootWindowInsets(it.window.decorView)!!.isVisible(WindowInsetsCompat.Type.ime()) }
        return open
    }
    protected fun press(text: String) { still(text); screen.onNodeWithText(text).performClick() }

    /** The keyboard moves the page when it comes and goes. A person taps what they see, so wait until it stands still. */
    protected fun still(text: String) {
        val node = screen.onNodeWithText(text)
        var last: Rect? = null
        var same = 0
        await("“$text” stands still") {
            reach(node)
            val now = node.fetchSemanticsNode().boundsInWindow
            same = if (now == last && !now.isEmpty) same + 1 else 0
            last = now
            Thread.sleep(50)
            same >= 4
        }
    }
}
