package bloodchat.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import bloodchat.R
import kotlinx.coroutines.delay

private const val LOOK_MS = 3_000L

/** "Check your inbox". It goes on by itself once the link is opened, here or anywhere else. */
@Composable
fun ConfirmScreen(model: ConfirmModel) {
    val owner = LocalLifecycleOwner.current
    LaunchedEffect(owner, model) { owner.repeatOnLifecycle(Lifecycle.State.STARTED) { while (true) { model.look(); delay(LOOK_MS) } } }
    ConfirmContent(model, model.asked)
}

@Composable
fun ConfirmContent(model: ConfirmModel, asked: String?) {
    val p = LocalPalette.current
    val type = LocalType.current
    val none = asked == ""
    Column(Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState())) {
        Narrow {
            Column(Modifier.padding(horizontal = Edge)) {
                Spacer(Modifier.height(36.dp))
                if (asked != null) {
                    Text(stringResource(if (none) R.string.add_email else R.string.check_inbox), Modifier.semantics { heading() }, style = type.title)
                    Text(if (none) stringResource(R.string.add_email_text) else stringResource(R.string.check_inbox_text, asked), Modifier.padding(top = 14.dp), color = p.quiet)
                    Spacer(Modifier.height(28.dp))
                    if (none || model.changing) {
                        Field(stringResource(R.string.email), model.email, enabled = !model.busy, holds = ContentType.EmailAddress,
                            options = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, KeyboardType.Email, ImeAction.Next))
                        Spacer(Modifier.height(18.dp))
                        Field(stringResource(R.string.your_password), model.password, hidden = true, enabled = !model.busy, holds = ContentType.Password,
                            options = KeyboardOptions(imeAction = ImeAction.Go), done = model::change)
                        Spacer(Modifier.height(22.dp))
                        Solid(stringResource(R.string.send_link), model::change, busy = model.busy)
                    } else {
                        Solid(stringResource(R.string.send_again), model::again, busy = model.busy)
                    }
                }
                Problem(model.error?.let { stringResource(it) }, Modifier.padding(top = 14.dp))
                model.done?.let { Text(stringResource(it), Modifier.padding(top = 14.dp).semantics { liveRegion = LiveRegionMode.Polite }) }
                Spacer(Modifier.height(10.dp))
                // Its text starts where all the other text does.
                if (asked != null && !none && !model.changing) Plain(stringResource(R.string.wrong_address), model::turnToChange, Modifier.offset(x = (-12).dp), enabled = !model.busy)
                Plain(stringResource(R.string.log_out), model::logOut, Modifier.offset(x = (-12).dp), enabled = !model.busy)
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}
