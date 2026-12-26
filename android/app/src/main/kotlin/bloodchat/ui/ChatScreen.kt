package bloodchat.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.currentStateAsState
import bloodchat.Line
import bloodchat.Live
import bloodchat.Note
import bloodchat.R
import bloodchat.isGone
import bloodchat.Session
import bloodchat.Shown
import bloodchat.arrange
import bloodchat.fits
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.drop

/** How long news stays for a screen reader to find. */
private const val NEWS_MS = 3_000L

/** What was written with one person, and a place to write more. */
@Composable
fun ChatScreen(session: Session, peer: String, back: () -> Unit) {
    val model = remember(session, peer) { session.with(peer) }
    val lines by model.lines.collectAsStateWithLifecycle()
    val read by model.readByPeer.collectAsStateWithLifecycle()
    val live by session.chat.state.collectAsStateWithLifecycle()

    // Read means that it was on the screen of someone who could see it, and that nothing is still missing.
    val watching = LocalLifecycleOwner.current.lifecycle.currentStateAsState().value.isAtLeast(Lifecycle.State.RESUMED)
    val latest = lines?.lastOrNull { it is Line.Stored && !it.mine }
    LaunchedEffect(latest, watching, live.live) { if (latest != null && watching && live.live) model.seen() }
    LaunchedEffect(model) { snapshotFlow { model.draft.text.toString() }.drop(1).collect { model.writing() } }

    ChatContent(peer, lines, read, live, model.draft, model.failed, back, model::send, model::earlier, model::remove)
}

@Composable
fun ChatContent(
    peer: String, lines: List<Line>?, readByPeer: Long, live: Live, draft: TextFieldState, failed: Boolean,
    back: () -> Unit, send: () -> Unit, earlier: () -> Unit, remove: (String) -> Unit,
) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxSize().background(p.surface).safeDrawingPadding()) {
        Bar(peer, live, back)
        Status(live)
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                lines == null -> Unit
                lines.isEmpty() -> if (live.live) Text(stringResource(R.string.empty_talk, peer), Modifier.padding(horizontal = Edge, vertical = 20.dp), color = p.quiet)
                else -> Lines(nameFor(peer), lines, readByPeer, earlier, remove)
            }
            if (lines != null) News(nameFor(peer), lines, live.live)
        }
        HorizontalDivider(color = p.line)
        if (isGone(peer)) Text(stringResource(R.string.gone), Modifier.padding(horizontal = Edge, vertical = 16.dp), color = p.quiet) else Composer(draft, failed, send)
    }
}

@Composable
private fun Bar(peer: String, live: Live, back: () -> Unit) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(start = 6.dp, end = Edge), verticalAlignment = Alignment.CenterVertically) {
        Back(back)
        Text(nameFor(peer), Modifier.weight(1f).padding(start = 2.dp).semantics { heading() }, style = LocalType.current.title.copy(fontSize = LocalType.current.motto.fontSize), maxLines = 1, overflow = TextOverflow.Ellipsis)
        val status = when { peer in live.typing -> R.string.writing; live.online[peer] == true -> R.string.online; peer in live.online -> R.string.offline_now; else -> null }
        if (status != null) Text(stringResource(status), Modifier.padding(start = 12.dp), color = p.quiet, maxLines = 1)
    }
    HorizontalDivider(color = p.line)
}

@Composable
fun Back(back: () -> Unit) {
    val p = LocalPalette.current
    val said = stringResource(R.string.back)
    val mirrored = LocalLayoutDirection.current == LayoutDirection.Rtl
    IconButton(back, Modifier.semantics { contentDescription = said }) {
        Canvas(Modifier.size(9.dp, 16.dp)) {
            val (tip, end) = if (mirrored) size.width to 0f else 0f to size.width
            val path = Path().apply { moveTo(end, 0f); lineTo(tip, size.height / 2); lineTo(end, size.height) }
            drawPath(path, p.ink, style = Stroke(2.5.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
    }
}

@Composable
private fun Lines(peer: String, lines: List<Line>, readByPeer: Long, earlier: () -> Unit, remove: (String) -> Unit) {
    val here = rememberHere()
    val times = rememberTimes(here)
    val shown = remember(lines, readByPeer, here) { arrange(lines, readByPeer, here.zone, here.now).asReversed() }
    // It is laid out from the bottom, so the newest message is the first and nothing jumps when older ones are added.
    val list = rememberLazyListState()
    val atEnd by remember { derivedStateOf { list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset < 120 } }

    // The list would stay with the message it showed. Someone at the end wants to see the new one, and whoever wrote it too.
    val newest = shown.first().line
    val before = remember { arrayOf<Any?>(key(newest)) }
    if (before[0] != key(newest)) {
        before[0] = key(newest)
        if (atEnd || newest is Line.Waiting) list.requestScrollToItem(0)
    }
    val nearTop by remember { derivedStateOf { (list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0) > list.layoutInfo.totalItemsCount - 25 } }
    LaunchedEffect(nearTop, lines.size) { if (nearTop) earlier() }

    LazyColumn(Modifier.fillMaxSize(), list, PaddingValues(horizontal = 16.dp, vertical = 14.dp), reverseLayout = true, horizontalAlignment = Alignment.CenterHorizontally) {
        items(shown, { key(it.line) }) { Bubble(peer, it, times, remove) }
    }
}

/** Tells a screen reader what arrives while the conversation is open. Android says what changes in a place that is
    marked for it, not what is new in a list. The place is empty again after a moment, so it is no extra stop. */
@Composable
private fun News(peer: String, lines: List<Line>, live: Boolean) {
    val newest = lines.lastOrNull { it is Line.Stored && !it.mine } as Line.Stored?
    // What was here when the conversation was opened is no news, and of many that were missed the last is enough.
    var known by remember { mutableLongStateOf(newest?.id ?: 0) }
    var news by remember { mutableStateOf<Line.Stored?>(null) }
    LaunchedEffect(newest?.id, live) {
        if (!live || newest == null || newest.id <= known) return@LaunchedEffect
        known = newest.id
        news = newest
    }
    LaunchedEffect(news) { if (news != null) { delay(NEWS_MS); news = null } }
    val said = news?.let { stringResource(R.string.they, peer, it.body) }
    Box(Modifier.size(1.dp).semantics { liveRegion = LiveRegionMode.Polite; if (said != null) contentDescription = said })
}

/** The same before and after the server has the message, so that its outline fills where it stands. */
private fun key(line: Line): Any = when (line) {
    is Line.Stored -> line.clientId ?: line.id
    is Line.Waiting -> line.clientId
}

private val Round = 20.dp
private val Square = 5.dp

/** One run of messages is one vessel: square where it continues, round where it begins and ends. */
@Composable
private fun Bubble(peer: String, shown: Shown, times: Times, remove: (String) -> Unit) {
    val p = LocalPalette.current
    val type = LocalType.current
    val line = shown.line
    val waiting = line as? Line.Waiting
    val vessel = if (line.mine) p.artery else p.vein
    // An empty vessel until the server has the message.
    val fill by animateColorAsState(if (waiting != null) vessel.copy(alpha = 0f) else vessel, tween(350), label = "fill")
    val ink by animateColorAsState(if (waiting != null) p.ink else p.onVessel, tween(350), label = "ink")
    val top = if (shown.starts) Round else Square
    val bottom = if (shown.ends) Round else Square
    val shape = RoundedCornerShape(top, top, bottom, bottom)
    val side = if (line.mine) Alignment.End else Alignment.Start

    Column(Modifier.widthIn(max = 720.dp).fillMaxWidth().padding(top = if (shown.starts) 14.dp else 2.dp), horizontalAlignment = side) {
        shown.day?.let {
            Text(dayText(it, times), Modifier.align(Alignment.CenterHorizontally).padding(top = 8.dp, bottom = 12.dp).semantics { heading() }, color = p.quiet, style = type.small.copy(fontWeight = type.strong.fontWeight))
        }
        val said = if (line.mine) stringResource(R.string.you, line.body) else stringResource(R.string.they, peer, line.body)
        val outline = if (waiting?.failed != null) Modifier.dashed(vessel, shown) else Modifier.border(2.dp, vessel, shape)
        Box(Modifier.fillMaxWidth(.82f).wrapContentWidth(side).widthIn(max = 576.dp).background(fill, shape).then(outline).padding(horizontal = 14.dp, vertical = 9.dp)) {
            // The colour of the selection has to show on red, on blue and on nothing.
            CompositionLocalProvider(LocalTextSelectionColors provides TextSelectionColors(p.ink, (if (waiting != null) p.quiet else Color.White).copy(alpha = .35f))) {
                SelectionContainer { Text(line.body, Modifier.semantics { if (shown.starts) contentDescription = said }, color = ink, style = type.written.copy(textDirection = TextDirection.Content)) }
            }
        }
        val bad = waiting?.failed != null
        noteText(shown.note, peer, line.at, times)?.let {
            Text(it, Modifier.padding(horizontal = 8.dp).padding(top = 3.dp), color = if (bad) p.alarm else p.quiet, style = type.small, textAlign = if (line.mine) TextAlign.End else TextAlign.Start)
        }
        if (waiting != null && bad) Plain(stringResource(R.string.remove), { remove(waiting.clientId) }, Modifier.offset(x = 4.dp))
    }
}

/** The outline of a message that nobody will get. */
private fun Modifier.dashed(color: Color, shown: Shown) = drawBehind {
    val half = 1.dp.toPx()
    fun corner(round: Boolean) = CornerRadius((if (round) Round else Square).toPx() - half)
    val (top, bottom) = corner(shown.starts) to corner(shown.ends)
    val path = Path().apply { addRoundRect(RoundRect(Rect(half, half, size.width - half, size.height - half), top, top, bottom, bottom)) }
    drawPath(path, color, style = Stroke(2 * half, pathEffect = PathEffect.dashPathEffect(floatArrayOf(6.dp.toPx(), 4.dp.toPx()))))
}

@Composable
private fun noteText(note: Note?, peer: String, at: Long, times: Times): String? = when (note) {
    null -> null
    Note.Sending -> stringResource(R.string.sending)
    Note.Time -> times.clock(at)
    Note.Read -> stringResource(R.string.read_at, times.clock(at))
    Note.NobodyThere -> stringResource(R.string.not_sent_nobody, peer)
    Note.NoReplyYet -> stringResource(R.string.not_sent_no_reply, peer)
    Note.ServerFull -> stringResource(R.string.not_sent_full)
    Note.NoSpace -> stringResource(R.string.not_sent_space)
    Note.Refused -> stringResource(R.string.not_sent)
}

@Composable
private fun Composer(draft: TextFieldState, failed: Boolean, send: () -> Unit) {
    val p = LocalPalette.current
    val type = LocalType.current
    val label = stringResource(R.string.message)
    val long = !fits(draft.text.toString())
    Column(Modifier.padding(horizontal = 16.dp, vertical = 10.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Bottom) {
            OutlinedTextField(
                draft, Modifier.weight(1f).semantics { contentDescription = label }, textStyle = type.written.copy(textDirection = TextDirection.Content), isError = long,
                placeholder = { Text(label, color = p.quiet) }, lineLimits = TextFieldLineLimits.MultiLine(1, 6), shape = Corner,
                keyboardOptions = KeyboardOptions(KeyboardCapitalization.Sentences),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = p.surface, unfocusedContainerColor = p.surface, errorContainerColor = p.surface,
                    focusedBorderColor = p.ink, unfocusedBorderColor = p.quiet, errorBorderColor = p.alarm, cursorColor = p.ink,
                ),
            )
            Solid(stringResource(R.string.send), send, wide = false)
        }
        Problem(if (long) stringResource(R.string.too_long) else if (failed) stringResource(R.string.not_stored) else null, Modifier.padding(top = 8.dp))
    }
}
