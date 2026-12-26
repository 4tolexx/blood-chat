package bloodchat.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import bloodchat.MIN_PASSWORD
import bloodchat.R
import bloodchat.lengthOf
import bloodchat.problemWith

/** One line to fill in, with its name above it. */
@Composable
fun Field(
    label: String,
    state: TextFieldState,
    modifier: Modifier = Modifier,
    hidden: Boolean = false,
    enabled: Boolean = true,
    options: KeyboardOptions = KeyboardOptions.Default,
    done: (() -> Unit)? = null,
    holds: ContentType? = null,
    style: TextStyle = LocalType.current.body,
    problem: String? = null,
    hint: String? = null,
) {
    val p = LocalPalette.current
    var revealed by remember { mutableStateOf(false) }
    // The field says its own name to a screen reader.
    val described = Modifier.fillMaxWidth().semantics {
        contentDescription = label
        if (holds != null) contentType = holds
        if (problem != null) error(problem)
    }
    val colors = OutlinedTextFieldDefaults.colors(
        focusedContainerColor = p.surface, unfocusedContainerColor = p.surface, disabledContainerColor = p.surface, errorContainerColor = p.surface,
        focusedBorderColor = p.ink, unfocusedBorderColor = p.quiet, disabledBorderColor = p.line, errorBorderColor = p.alarm,
        cursorColor = p.ink, disabledTextColor = p.quiet,
    )
    // Without something to do, the keyboard does what its key says, such as going to the next field.
    val action = KeyboardActionHandler { byDefault -> if (done != null) done() else byDefault() }
    Column(modifier.fillMaxWidth()) {
        Text(label, Modifier.padding(bottom = 6.dp).clearAndSetSemantics { }, style = LocalType.current.strong)
        if (hidden) {
            OutlinedSecureTextField(
                state, described, enabled = enabled, textStyle = style, isError = problem != null, shape = Corner, colors = colors,
                textObfuscationMode = if (revealed) TextObfuscationMode.Visible else TextObfuscationMode.RevealLastTyped,
                keyboardOptions = options.copy(keyboardType = KeyboardType.Password, autoCorrectEnabled = false), onKeyboardAction = action,
                trailingIcon = { Plain(stringResource(if (revealed) R.string.hide else R.string.show), { revealed = !revealed }, Modifier.padding(end = 4.dp)) },
            )
        } else {
            OutlinedTextField(
                state, described, enabled = enabled, textStyle = style, isError = problem != null, shape = Corner, colors = colors,
                placeholder = hint?.let { { Text(it, color = p.quiet) } }, keyboardOptions = options, onKeyboardAction = action, lineLimits = TextFieldLineLimits.SingleLine,
            )
        }
    }
}

/** What the screen is for. While it works, it can't be pressed again. */
@Composable
fun Solid(text: String, press: () -> Unit, modifier: Modifier = Modifier, busy: Boolean = false, enabled: Boolean = true, wide: Boolean = true) {
    val p = LocalPalette.current
    Button(
        onClick = press,
        modifier = (if (wide) modifier.fillMaxWidth() else modifier).heightIn(min = 56.dp),
        enabled = enabled && !busy,
        shape = Corner,
        colors = ButtonDefaults.buttonColors(p.ink, p.ground, if (busy) p.ink else p.line, if (busy) p.ground else p.quiet),
        // As high as a field beside it, whatever the size of the type.
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 16.dp),
    ) {
        if (busy) CircularProgressIndicator(Modifier.size(22.dp).testTag("busy"), color = p.ground, strokeWidth = 2.5.dp)
        else Text(text, style = LocalType.current.head)
    }
}

/** Everything else that can be pressed. */
@Composable
fun Plain(text: String, press: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    val p = LocalPalette.current
    TextButton(
        onClick = press,
        modifier = modifier.heightIn(min = 48.dp),
        enabled = enabled,
        shape = Corner,
        colors = ButtonDefaults.textButtonColors(contentColor = p.ink, disabledContentColor = p.quiet),
        contentPadding = PaddingValues(horizontal = 12.dp),
    ) { Text(text, style = LocalType.current.strong) }
}

/** A line of a list. With `open`, more of it can be unfolded below. */
@Composable
fun Entry(text: String, press: () -> Unit, enabled: Boolean = true, open: Boolean? = null) {
    val p = LocalPalette.current
    val turn by animateFloatAsState(if (open == true) 180f else 0f, label = "turn")
    Row(
        Modifier.fillMaxWidth().clip(Corner).clickable(enabled, role = Role.Button, onClick = press).heightIn(min = 60.dp).semantics {
            if (open == true) collapse { press(); true } else if (open == false) expand { press(); true }
        },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, Modifier.weight(1f).padding(vertical = 12.dp), color = if (enabled) p.ink else p.quiet, style = LocalType.current.head)
        if (open != null) Canvas(Modifier.padding(start = 12.dp, end = 4.dp).size(14.dp, 8.dp).rotate(turn)) {
            val path = Path().apply { moveTo(0f, 0f); lineTo(size.width / 2, size.height); lineTo(size.width, 0f) }
            drawPath(path, p.quiet, style = Stroke(2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
    }
}

/** Something that went wrong. A screen reader says it at once. */
@Composable
fun Problem(text: String?, modifier: Modifier = Modifier) {
    if (text != null) Text(text, modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = LocalPalette.current.alarm)
}

/**
 * The vessels of the page: one artery that divides, turns, and comes back as one vein. It fills once,
 * when the app is opened.
 */
@Composable
fun Vessels(modifier: Modifier = Modifier) {
    val p = LocalPalette.current
    var flowed by rememberSaveable { mutableStateOf(false) }
    val flow = remember { Animatable(if (flowed) 1f else 0f) }
    LaunchedEffect(Unit) {
        flow.animateTo(1f, tween(1_600, easing = CubicBezierEasing(.2f, .6f, .2f, 1f)))
        flowed = true
    }
    Canvas(modifier) {
        // The drawing is 800 by 900 in the page. Here it lies flatter, and keeps to its own part of the screen.
        val sx = size.width / 800f
        val sy = size.height / 780f
        val brush = Brush.verticalGradient(0f to p.artery, .42f to p.artery, .58f to p.vein, 1f to p.vein, startY = 0f, endY = size.height)
        val stroke = Stroke(width = 11f * sx, cap = StrokeCap.Butt)
        for (i in 0..6) {
            fun x(v: Float) = v * sx
            fun y(v: Float) = (v - 60f) * sy
            val trunk = 250f + 9f * i
            val branch = 90f + 48f * i
            val turn = 547f - 26.3f * i
            val far = 842f - 65.6f * i
            val whole = Path().apply {
                moveTo(x(-20f), y(trunk)); lineTo(x(60f), y(trunk))
                cubicTo(x(190f), y(trunk), x(190f), y(branch), x(320f), y(branch))
                lineTo(x(turn), y(branch))
                cubicTo(x(far), y(branch), x(far), y(900f - branch), x(turn), y(900f - branch))
                lineTo(x(320f), y(900f - branch))
                cubicTo(x(190f), y(900f - branch), x(190f), y(900f - trunk), x(60f), y(900f - trunk))
                lineTo(x(-20f), y(900f - trunk))
            }
            if (flow.value >= 1f) drawPath(whole, brush, style = stroke) else {
                val measure = PathMeasure().apply { setPath(whole, false) }
                val part = Path()
                if (measure.getSegment(0f, measure.length * flow.value, part, true)) drawPath(part, brush, style = stroke)
            }
        }
    }
}

/** Centres a narrow column on wide screens, and lets it fill a phone. */
@Composable
fun Narrow(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Box(modifier.fillMaxWidth(), Alignment.TopCenter) { Box(Modifier.widthIn(max = 480.dp).fillMaxWidth()) { content() } }
}

/** Says under a field for a new password what is still missing, while it is typed. Any character will do. */
@Composable
fun PasswordHint(password: String, username: String) {
    val left = MIN_PASSWORD - lengthOf(password)
    val problem = remember(password, username) { problemWith(password, username) }
    val words = when {
        password.isEmpty() -> stringResource(R.string.hint_password)
        left > 0 -> pluralStringResource(R.plurals.hint_short, left, left)
        problem != null -> stringResource(R.string.hint_common)
        else -> stringResource(R.string.hint_good)
    }
    Text(words, Modifier.padding(top = 10.dp), color = LocalPalette.current.quiet, style = LocalType.current.small)
}
