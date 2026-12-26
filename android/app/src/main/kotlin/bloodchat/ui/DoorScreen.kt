package bloodchat.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import bloodchat.R

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DoorScreen(model: DoorModel, notice: String? = null) {
    val shown = model.shown
    if (shown != null) return RecoveryKeyScreen(shown)
    val p = LocalPalette.current
    val type = LocalType.current
    val plain = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, KeyboardType.Ascii, ImeAction.Next)
    Column(Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState())) {
        // The keyboard needs the room more than the drawing does.
        AnimatedVisibility(!WindowInsets.isImeVisible) { Vessels(Modifier.fillMaxWidth().height(208.dp).padding(top = 12.dp)) }
        Narrow {
            Column(Modifier.padding(horizontal = Edge)) {
                Spacer(Modifier.height(28.dp))
                Text(stringResource(R.string.app_name), Modifier.semantics { heading() }, style = type.name)
                Text(stringResource(R.string.motto), Modifier.padding(top = 6.dp), color = p.quiet, style = type.motto)
                Spacer(Modifier.height(28.dp))

                Field(stringResource(if (model.doing == Doing.LogIn && model.mails == true) R.string.username_or_email else R.string.username), model.name, enabled = !model.busy, options = plain,
                    holds = if (model.doing == Doing.Register) ContentType.NewUsername else ContentType.Username)
                if (model.doing == Doing.Register) Text(stringResource(R.string.hint_name), Modifier.padding(top = 10.dp), color = p.quiet, style = type.small)
                if (model.doing == Doing.Register && model.mails == true) {
                    Spacer(Modifier.height(18.dp))
                    Field(stringResource(R.string.email), model.email, enabled = !model.busy, options = plain.copy(keyboardType = KeyboardType.Email), holds = ContentType.EmailAddress)
                    Text(stringResource(R.string.hint_email), Modifier.padding(top = 10.dp), color = p.quiet, style = type.small)
                }
                if (model.doing == Doing.Recover) {
                    Spacer(Modifier.height(18.dp))
                    Field(stringResource(R.string.recovery_key), model.recoveryKey, enabled = !model.busy,
                        options = plain.copy(capitalization = KeyboardCapitalization.Characters))
                }
                Spacer(Modifier.height(18.dp))
                Field(
                    stringResource(if (model.doing == Doing.Recover) R.string.new_password else R.string.password),
                    model.password, hidden = true, enabled = !model.busy, options = plain.copy(imeAction = ImeAction.Go), done = model::enter,
                    holds = if (model.doing == Doing.LogIn) ContentType.Password else ContentType.NewPassword,
                )
                if (model.doing != Doing.LogIn) PasswordHint(model.password.written, model.name.written)
                Problem(model.error?.let { stringResource(it) } ?: notice?.takeIf { model.doing == Doing.LogIn }, Modifier.padding(top = 14.dp))
                Spacer(Modifier.height(22.dp))
                Solid(
                    stringResource(when (model.doing) { Doing.LogIn -> R.string.log_in; Doing.Register -> R.string.create_account; Doing.Recover -> R.string.set_new_password }),
                    model::enter, busy = model.busy,
                )
                Spacer(Modifier.height(10.dp))
                FlowRow(itemVerticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(when (model.doing) { Doing.LogIn -> R.string.new_here; Doing.Register -> R.string.have_account; Doing.Recover -> R.string.remembered }), Modifier.padding(end = 10.dp), color = p.quiet)
                    Plain(stringResource(if (model.doing == Doing.LogIn) R.string.create_an_account else R.string.log_in),
                        { model.turnTo(if (model.doing == Doing.LogIn) Doing.Register else Doing.LogIn) }, Modifier.offset(x = (-12).dp), enabled = !model.busy)
                }
                // Its text starts where all the other text does.
                if (model.doing == Doing.LogIn) Plain(stringResource(R.string.forgot), { model.turnTo(Doing.Recover) }, Modifier.offset(x = (-12).dp), enabled = !model.busy)
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}
