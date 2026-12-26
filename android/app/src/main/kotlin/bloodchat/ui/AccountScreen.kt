package bloodchat.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.layout.Box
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
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import bloodchat.R

@Composable
fun AccountScreen(name: String, model: AccountModel, back: () -> Unit) {
    val shown = model.shown
    if (shown != null) return RecoveryKeyScreen(shown)
    if (model.doubting) AlertDialog(
        model::stay, { Plain(stringResource(R.string.log_out), { model.logOut(sure = true) }) }, shape = Corner, containerColor = LocalPalette.current.surface,
        dismissButton = { Plain(stringResource(R.string.cancel), model::stay) }, text = { Text(stringResource(R.string.lose_unsent), color = LocalPalette.current.ink) },
    )
    val p = LocalPalette.current
    val type = LocalType.current
    Column(Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState())) {
        Narrow {
            Column(Modifier.padding(horizontal = Edge)) {
                Box(Modifier.padding(top = 6.dp, bottom = 10.dp).offset(x = (-18).dp)) { Back(back) }
                Text(stringResource(R.string.your_account), color = p.quiet)
                Text(name, Modifier.semantics { heading() }, style = type.title)
                Spacer(Modifier.height(20.dp))
                model.done?.let { Text(stringResource(it), Modifier.padding(bottom = 14.dp).semantics { liveRegion = LiveRegionMode.Polite }) }
                HorizontalDivider(color = p.line)

                Entry(stringResource(R.string.change_password), { model.turnTo(Changing.Password) }, !model.busy, model.changing == Changing.Password)
                AnimatedVisibility(model.changing == Changing.Password) {
                    Column {
                        Field(stringResource(R.string.current_password), model.current, hidden = true, enabled = !model.busy,
                            options = KeyboardOptions(imeAction = ImeAction.Next), holds = ContentType.Password)
                        Spacer(Modifier.height(18.dp))
                        Field(stringResource(R.string.new_password), model.new, hidden = true, enabled = !model.busy,
                            options = KeyboardOptions(imeAction = ImeAction.Go), done = model::changePassword, holds = ContentType.NewPassword)
                        PasswordHint(model.new.written, name)
                        Problem(model.error?.let { stringResource(it) }, Modifier.padding(top = 14.dp))
                        Solid(stringResource(R.string.save_new_password), model::changePassword, Modifier.padding(top = 20.dp, bottom = 24.dp), busy = model.busy)
                    }
                }
                HorizontalDivider(color = p.line)

                Entry(stringResource(R.string.new_recovery_key), { model.turnTo(Changing.Recovery) }, !model.busy, model.changing == Changing.Recovery)
                AnimatedVisibility(model.changing == Changing.Recovery) {
                    Column {
                        Text(stringResource(R.string.new_recovery_why), Modifier.padding(bottom = 18.dp), color = p.quiet)
                        Field(stringResource(R.string.current_password), model.current, hidden = true, enabled = !model.busy,
                            options = KeyboardOptions(imeAction = ImeAction.Go), done = { model.changeRecovery(name) }, holds = ContentType.Password)
                        Problem(model.error?.let { stringResource(it) }, Modifier.padding(top = 14.dp))
                        Solid(stringResource(R.string.make_key), { model.changeRecovery(name) }, Modifier.padding(top = 20.dp, bottom = 24.dp), busy = model.busy)
                    }
                }
                HorizontalDivider(color = p.line)

                Entry(stringResource(R.string.log_out), { model.logOut() }, !model.busy)
                if (model.changing == Changing.Nothing) Problem(model.error?.let { stringResource(it) })
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}
