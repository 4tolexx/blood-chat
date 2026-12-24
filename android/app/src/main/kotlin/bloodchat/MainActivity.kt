package bloodchat

import android.os.Build
import android.os.Bundle
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import bloodchat.ui.AccountModel
import bloodchat.ui.AccountScreen
import bloodchat.ui.BloodTheme
import bloodchat.ui.DoorModel
import bloodchat.ui.DoorScreen
import bloodchat.ui.LocalPalette

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // Before Android 9 the first field would get the focus by itself, and the keyboard would come unasked.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) findViewById<View>(android.R.id.content).run { isFocusableInTouchMode = true; requestFocus() }
        val app = (application as BloodChat).app
        setContent { BloodTheme { Screens(app) } }
    }
}

@Composable
private fun Screens(app: App) {
    val who by app.who.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize().background(LocalPalette.current.ground)) {
        when (val now = who) {
            Who.Unknown -> Unit
            Who.Nobody -> DoorScreen(viewModel { DoorModel(app) })
            is Who.Someone -> AccountScreen(now.name, viewModel(key = now.name) { AccountModel(app) })
        }
    }
}
