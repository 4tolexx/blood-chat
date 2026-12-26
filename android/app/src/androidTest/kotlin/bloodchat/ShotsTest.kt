package bloodchat

import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Density
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import bloodchat.ui.AccountModel
import bloodchat.ui.AccountScreen
import bloodchat.ui.BloodTheme
import bloodchat.ui.Changing
import bloodchat.ui.ConfirmContent
import bloodchat.ui.ConfirmModel
import bloodchat.ui.Doing
import bloodchat.ui.DoorModel
import bloodchat.ui.DoorScreen
import bloodchat.ui.LocalPalette
import bloodchat.ui.RecoveryKeyContent
import bloodchat.ui.ShownKey
import bloodchat.ui.ChatContent
import bloodchat.ui.TalksContent
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.input.TextFieldState
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.Test

/** Draws every screen in light, dark and large, for people to look at. ./shots.sh collects the pictures. */
class ShotsTest {
    @get:Rule val screen = createAndroidComposeRule<ComponentActivity>()

    private class Look(val name: String, val dark: Boolean, val font: Float)
    private val looks = listOf(Look("light", false, 1f), Look("dark", true, 1f), Look("large", false, 2f))

    private val session = runBlocking { Session.open(app, "ada") }
    private val live = Live(connected = true, live = true, online = mapOf("ben" to true, "chidi" to false), typing = setOf("amaka"))
    private val now = System.currentTimeMillis()
    private val talks = listOf(
        Talk("ben", "Perfect. See you at the gate at seven, and bring the blue umbrella", now - 60_000, false, 2),
        Talk("amaka", "Ẹ káàárọ̀! Ṣé o ti jí?", now - 3_600_000, false, 0),
        Talk("chidi", "I’ll ask them tomorrow", now - 26 * 3_600_000, true, 0),
        Talk("a_very_long_name_that_someone_has", "ok", now - 90 * 3_600_000, false, 128),
    )
    private fun line(id: Long, minutesAgo: Int, mine: Boolean, body: String) = Line.Stored(id, body, now - minutesAgo * 60_000L, mine)
    private val lines = listOf(
        line(1, 1_500, false, "Are you coming on Friday?"), line(2, 1_490, true, "Yes!"),
        line(3, 95, false, "Good."), line(4, 94, false, "The train leaves at ten past seven, from platform 3, so be there a little earlier than last time 😅"), line(5, 94, false, "Bring Amaka too"),
        line(6, 40, true, "She’s already packed"), line(7, 39, true, "Do we need tickets?"), line(8, 39, true, "I can buy them now"),
        line(9, 2, false, "Please do 🙏"), Line.Waiting("a", "Done", now, null),
    )
    private val refused = listOf(line(1, 9, true, "Hi Ben"), Line.Waiting("b", "Is this you?", now, "no_such_user"))

    private val screens: List<Pair<String, @Composable () -> Unit>> = run {
        val register = DoorModel(app, mails = true).apply { turnTo(Doing.Register); name.setTextAndPlaceCursorAtEnd("ada"); email.setTextAndPlaceCursorAtEnd("ada@example.org"); password.setTextAndPlaceCursorAtEnd("correct horse battery") }
        val recover = DoorModel(app).apply { turnTo(Doing.Recover) }
        val shown = ShownKey("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ", "ada")
        val changing = AccountModel(app, session).apply { turnTo(Changing.Password) }
        listOf(
            "door" to { DoorScreen(DoorModel(app, mails = true)) },
            "register" to { DoorScreen(register) },
            "recover" to { DoorScreen(recover) },
            "confirm" to { ConfirmContent(ConfirmModel(app), "ada@example.org") },
            "confirm-add" to { ConfirmContent(ConfirmModel(app), "") },
            "key" to { RecoveryKeyContent(shown) },
            "key-shown" to { RecoveryKeyContent(shown, startRevealed = true) },
            "account" to { AccountScreen("ada", AccountModel(app, session)) {} },
            "account-password" to { AccountScreen("ada", changing) {} },
            "talks" to { TalksContent("ada", talks, live, rememberLazyListState(), {}, {}) },
            "talks-none" to { TalksContent("ada", emptyList(), live, rememberLazyListState(), {}, {}) },
            "chat" to { ChatContent("ben", lines, 8, live, TextFieldState(), false, {}, {}, {}, {}) },
            "chat-gone" to { ChatContent("deleted-7", lines.take(3), 8, live, TextFieldState(), false, {}, {}, {}, {}) },
            "chat-refused" to { ChatContent("bne", refused, 0, Live(failures = 3), TextFieldState("And another thing, which takes more than one line to say."), false, {}, {}, {}, {}) },
        )
    }

    @Test fun shots() {
        var now by mutableStateOf(looks[0] to screens[0])
        screen.setContent {
            val (look, what) = now
            key(look.name, what.first) {
                CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, look.font)) {
                    BloodTheme(look.dark) { Box(Modifier.fillMaxSize().background(LocalPalette.current.ground)) { what.second() } }
                }
            }
        }
        val folder = screen.activity.getExternalFilesDir("shots")!!
        for (look in looks) for (what in screens) {
            now = look to what
            screen.waitForIdle()
            folder.resolve("${what.first}.${look.name}.png").outputStream().use { screen.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
    }
}
