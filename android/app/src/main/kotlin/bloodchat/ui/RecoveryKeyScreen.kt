package bloodchat.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.PersistableBundle
import android.view.WindowManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import bloodchat.R
import bloodchat.tidy
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Shows a new recovery key until the person has shown that they have it, or gives up. */
@Composable
fun RecoveryKeyScreen(shown: ShownKey) {
    // No screenshots, and nothing in the list of recent apps.
    val window = LocalActivity.current?.window
    DisposableEffect(window) {
        window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        onDispose { window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE) }
    }
    BackHandler { shown.giveUp() }
    RecoveryKeyContent(shown)
}

@Composable
fun RecoveryKeyContent(shown: ShownKey, startRevealed: Boolean = false) {
    val p = LocalPalette.current
    val type = LocalType.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var revealed by remember { mutableStateOf(startRevealed) }
    var copied by remember { mutableStateOf(false) }
    // Null until someone tries.
    var filed by remember { mutableStateOf<Boolean?>(null) }
    val typed = remember { TextFieldState() }
    // What was typed when we last checked, so that the complaint goes with the next letter.
    var refused by remember { mutableStateOf<String?>(null) }
    val wrong = refused == typed.written
    val fileText = stringResource(R.string.key_file, shown.owner, shown.key)
    val fileName = stringResource(R.string.key_file_name)
    val file = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) { place ->
        if (place != null) scope.launch {
            filed = withContext(Dispatchers.IO) {
                try { context.contentResolver.openOutputStream(place, "wt")?.use { it.write(fileText.encodeToByteArray()) } != null } catch (_: IOException) { false } catch (_: SecurityException) { false }
            }
        }
    }
    fun check() { if (tidy(typed.written) == shown.key.takeLast(4)) shown.saved() else refused = typed.written }

    Column(Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState())) {
        Narrow {
            Column(Modifier.padding(horizontal = Edge)) {
                Spacer(Modifier.height(36.dp))
                Text(stringResource(R.string.your_recovery_key), Modifier.semantics { heading() }, style = type.title)
                Text(stringResource(R.string.recovery_why), Modifier.padding(top = 10.dp, bottom = 22.dp))

                KeyBlock(shown.key, revealed)
                FlowRow(Modifier.offset(x = (-12).dp).padding(top = 4.dp)) {
                    Plain(stringResource(if (revealed) R.string.hide_key else R.string.show_key), { revealed = !revealed })
                    Plain(stringResource(if (copied) R.string.copied else R.string.copy_key), { copy(context, shown.key); copied = true })
                    Plain(stringResource(if (filed == true) R.string.saved_file else R.string.save_file), { file.launch(fileName) })
                }
                Text(stringResource(R.string.copy_warning), color = p.quiet, style = type.small)
                if (filed == false) Problem(stringResource(R.string.not_saved_file), Modifier.padding(top = 8.dp))

                Spacer(Modifier.height(28.dp))
                val problem = if (wrong) stringResource(R.string.wrong_group) else null
                Field(
                    stringResource(R.string.last_group), typed, style = type.key, problem = problem,
                    options = KeyboardOptions(KeyboardCapitalization.Characters, autoCorrectEnabled = false, KeyboardType.Ascii, ImeAction.Done),
                    done = ::check,
                )
                Problem(problem, Modifier.padding(top = 10.dp))
                Spacer(Modifier.height(20.dp))
                Solid(stringResource(R.string.have_saved), ::check)
                Plain(stringResource(R.string.cancel), shown::giveUp, Modifier.offset(x = (-12).dp).padding(top = 6.dp))
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}

/** Letters of one width, in groups, so that it can be copied by hand without losing the place. */
@Composable
private fun KeyBlock(key: String, revealed: Boolean) {
    val p = LocalPalette.current
    val style = LocalType.current.key
    val hidden = stringResource(R.string.recovery_hidden)
    val group = rememberTextMeasurer().measure("0000", style, maxLines = 1).size.width
    BoxWithConstraints(
        Modifier.fillMaxWidth().background(p.surface, Corner).padding(horizontal = 18.dp, vertical = 16.dp).testTag("recovery key")
            .semantics(mergeDescendants = true) { contentDescription = if (revealed) key else hidden },
    ) {
        // Four beside each other, or fewer when large text needs the room. No letter may be cut off.
        val gap = with(LocalDensity.current) { 14.dp.roundToPx() }
        val beside = listOf(4, 2).firstOrNull { it * group + (it - 1) * gap <= constraints.maxWidth } ?: 1
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (row in key.split("-").chunked(beside)) {
                Row(Modifier.fillMaxWidth(), if (beside == 4) Arrangement.SpaceBetween else Arrangement.spacedBy(28.dp), Alignment.CenterVertically) {
                    for (letters in row) Text(if (revealed) letters else "••••", color = if (revealed) p.ink else p.quiet, style = style, maxLines = 1)
                }
            }
        }
    }
}

private fun copy(context: Context, key: String) {
    val clip = ClipData.newPlainText(context.getString(R.string.recovery_key), key)
    // Keeps the key out of the little preview that Android shows. The name is older than its constant.
    clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
}
