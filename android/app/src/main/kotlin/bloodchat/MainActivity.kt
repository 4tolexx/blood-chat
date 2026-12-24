package bloodchat

import android.os.Build
import android.os.Bundle
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import bloodchat.ui.AccountModel
import bloodchat.ui.AccountScreen
import bloodchat.ui.BloodTheme
import bloodchat.ui.ChatScreen
import bloodchat.ui.DoorModel
import bloodchat.ui.DoorScreen
import bloodchat.ui.Edge
import bloodchat.ui.LocalPalette
import bloodchat.ui.Problem
import bloodchat.ui.Solid
import bloodchat.ui.TalksScreen
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // Before Android 9 the first field would get the focus by itself, and the keyboard would come unasked.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) findViewById<View>(android.R.id.content).run { isFocusableInTouchMode = true; requestFocus() }
        val app = (application as BloodChat).app
        setContent { BloodTheme { Screens(app) } }
    }

    override fun onStart() { super.onStart(); (application as BloodChat).app.foreground() }
    override fun onStop() { (application as BloodChat).app.background(); super.onStop() }
}

@Composable
private fun Screens(app: App) {
    val who by app.who.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize().background(LocalPalette.current.ground)) {
        when (val now = who) {
            Who.Unknown -> Unit
            is Who.Nobody -> DoorScreen(viewModel { DoorModel(app) }, now.last?.let {
                if (now.unsent > 0) pluralStringResource(R.plurals.ended_unsent, now.unsent, now.unsent, it) else stringResource(R.string.logged_out)
            })
            is Who.Someone -> key(now.session) { Inside(app, now.session) }
            Who.Stuck -> Stuck(app)
        }
    }
}

private const val LIST = ""
private const val ACCOUNT = "/account"

/** The three places of someone who is logged in. */
@Composable
private fun Inside(app: App, session: Session) {
    // A name, or one of the two above, neither of which can be one.
    var place by rememberSaveable { mutableStateOf(LIST) }
    val list = rememberLazyListState()
    BackHandler(place != LIST) { place = LIST }
    AnimatedContent(place, transitionSpec = {
        // The list lies to the left of everything it leads to.
        val towards = if (targetState == LIST) -1 else 1
        (slideInHorizontally(tween(240)) { it / 6 * towards } + fadeIn(tween(200))) togetherWith (slideOutHorizontally(tween(240)) { -it / 6 * towards } + fadeOut(tween(120)))
    }, label = "place") { now ->
        when (now) {
            LIST -> TalksScreen(session, list, { place = it }, { place = ACCOUNT })
            ACCOUNT -> AccountScreen(session.me, viewModel(key = "${System.identityHashCode(session)}") { AccountModel(app, session) }) { place = LIST }
            else -> ChatScreen(session, now) { place = LIST }
        }
    }
}

@Composable
private fun Stuck(app: App) {
    val scope = rememberCoroutineScope()
    Column(Modifier.safeDrawingPadding().padding(Edge)) {
        Problem(stringResource(R.string.not_opened), Modifier.padding(bottom = 20.dp))
        Solid(stringResource(R.string.try_again), { scope.launch { app.look() } })
    }
}
