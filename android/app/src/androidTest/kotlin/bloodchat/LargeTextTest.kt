package bloodchat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import bloodchat.ui.BloodTheme
import bloodchat.ui.RecoveryKeyContent
import bloodchat.ui.ShownKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class LargeTextTest {
    @get:Rule val screen = createComposeRule()

    /** A key with a letter missing opens nothing. */
    @Test fun theWholeRecoveryKeyIsReadableOnASmallScreenWithLargeText() {
        val key = "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ"
        screen.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                BloodTheme { Box(Modifier.requiredWidth(320.dp)) { RecoveryKeyContent(ShownKey(key, "ada"), startRevealed = true) } }
            }
        }
        var end = -1f to -1f
        for (group in key.split("-")) {
            val node = screen.onNodeWithText(group, useUnmergedTree = true).fetchSemanticsNode()
            val got = mutableListOf<TextLayoutResult>()
            assertTrue(node.config[SemanticsActions.GetTextLayoutResult].action!!(got))
            assertEquals("letters of $group that fit", 4, got.single().getLineEnd(0))
            assertEquals(1, got.single().lineCount)
            val box = node.boundsInRoot
            assertTrue("$group touches the one before", box.top > end.first || box.left >= end.second + 8)
            end = box.top to box.right
        }
    }
}
