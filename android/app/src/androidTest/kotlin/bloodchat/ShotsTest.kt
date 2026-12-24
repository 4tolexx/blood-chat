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
import bloodchat.ui.Doing
import bloodchat.ui.DoorModel
import bloodchat.ui.DoorScreen
import bloodchat.ui.LocalPalette
import bloodchat.ui.RecoveryKeyContent
import bloodchat.ui.ShownKey
import org.junit.Rule
import org.junit.Test

/** Draws every screen in light, dark and large, for people to look at. ./shots.sh collects the pictures. */
class ShotsTest {
    @get:Rule val screen = createAndroidComposeRule<ComponentActivity>()

    private class Look(val name: String, val dark: Boolean, val font: Float)
    private val looks = listOf(Look("light", false, 1f), Look("dark", true, 1f), Look("large", false, 2f))

    private val screens: List<Pair<String, @Composable () -> Unit>> = run {
        val register = DoorModel(app).apply { turnTo(Doing.Register); name.setTextAndPlaceCursorAtEnd("ada"); password.setTextAndPlaceCursorAtEnd("correct horse") }
        val recover = DoorModel(app).apply { turnTo(Doing.Recover) }
        val shown = ShownKey("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ", "ada")
        val changing = AccountModel(app).apply { turnTo(Changing.Password) }
        listOf(
            "door" to { DoorScreen(DoorModel(app)) },
            "register" to { DoorScreen(register) },
            "recover" to { DoorScreen(recover) },
            "key" to { RecoveryKeyContent(shown) },
            "key-shown" to { RecoveryKeyContent(shown, startRevealed = true) },
            "account" to { AccountScreen("ada", AccountModel(app)) },
            "account-password" to { AccountScreen("ada", changing) },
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
