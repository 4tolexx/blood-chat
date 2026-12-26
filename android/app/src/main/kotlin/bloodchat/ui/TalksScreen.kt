package bloodchat.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import bloodchat.Live
import bloodchat.R
import bloodchat.Session
import bloodchat.Talk
import bloodchat.cleanName
import kotlinx.coroutines.delay

private val USERNAME = Regex("[a-z0-9_]{3,32}")

/** Everyone the person writes with, and a way to write to someone new. */
@Composable
fun TalksScreen(session: Session, list: LazyListState, open: (String) -> Unit, account: () -> Unit) {
    val talks by session.talks.collectAsStateWithLifecycle()
    val live by session.chat.state.collectAsStateWithLifecycle()
    TalksContent(session.me, talks, live, list, open, account)
}

@Composable
fun TalksContent(me: String, talks: List<Talk>?, live: Live, list: LazyListState, open: (String) -> Unit, account: () -> Unit) {
    val p = LocalPalette.current
    val type = LocalType.current
    val times = rememberTimes(rememberHere())
    Column(Modifier.fillMaxSize().safeDrawingPadding()) {
        Status(live)
        LazyColumn(Modifier.fillMaxSize(), list, PaddingValues(bottom = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            item("head") {
                Narrow {
                    Column(Modifier.padding(horizontal = Edge)) {
                        Row(Modifier.fillMaxWidth().padding(top = 20.dp, bottom = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(me, Modifier.weight(1f).semantics { heading() }, style = type.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Plain(stringResource(R.string.account), account, Modifier.offset(x = 12.dp))
                        }
                        Find(open)
                    }
                }
            }
            items(talks.orEmpty(), { it.peer }) { talk ->
                Narrow { TalkRow(talk, talk.peer in live.typing, live.online[talk.peer] == true, times) { open(talk.peer) } }
            }
            if (talks?.isEmpty() == true && live.live) item("none") {
                Narrow { Text(stringResource(R.string.no_talks), Modifier.padding(horizontal = Edge), color = p.quiet) }
            }
        }
    }
}

@Composable
private fun Find(open: (String) -> Unit) {
    val name = remember { TextFieldState() }
    // What was typed when we last looked, so that the complaint goes with the next letter.
    var refused by remember { mutableStateOf<String?>(null) }
    val problem = if (refused == name.written) stringResource(R.string.bad_peer) else null
    fun go() {
        val peer = cleanName(name.written)
        if (USERNAME.matches(peer)) { name.clearText(); open(peer) } else refused = name.written
    }
    Row(verticalAlignment = Alignment.Bottom) {
        Field(
            stringResource(R.string.write_to), name, Modifier.weight(1f), hint = stringResource(R.string.their_username), problem = problem, done = ::go,
            options = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, KeyboardType.Ascii, ImeAction.Go),
        )
        Solid(stringResource(R.string.open), ::go, Modifier.padding(start = 10.dp), wide = false)
    }
    Problem(problem, Modifier.padding(top = 10.dp))
    Box(Modifier.padding(bottom = 14.dp))
}

@Composable
private fun TalkRow(talk: Talk, typing: Boolean, online: Boolean, times: Times, open: () -> Unit) {
    val p = LocalPalette.current
    val type = LocalType.current
    val isOnline = stringResource(R.string.online)
    // The touch reaches further out than the text, which stays in line with everything else.
    Column(Modifier.padding(horizontal = Edge - 12.dp).clip(Corner).clickable(onClick = open).fillMaxWidth().padding(horizontal = 12.dp, vertical = 11.dp)) {
        Row {
            Row(Modifier.weight(1f).alignByBaseline(), verticalAlignment = Alignment.CenterVertically) {
                Text(nameFor(talk.peer), Modifier.weight(1f, fill = false), style = type.head, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (online) Box(Modifier.padding(start = 8.dp).size(8.dp).background(p.ink, CircleShape).semantics { contentDescription = isOnline })
            }
            Text(times.brief(talk.lastAt), Modifier.padding(start = 12.dp).alignByBaseline(), color = p.quiet, style = type.small)
        }
        Row(Modifier.padding(top = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            val last = talk.lastBody.lineSequence().joinToString(" ")
            Text(
                if (typing) stringResource(R.string.writing) else if (talk.lastMine) stringResource(R.string.you, last) else last,
                Modifier.weight(1f), color = p.quiet, style = if (typing) type.body else type.written, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            if (talk.unread > 0) {
                val said = pluralStringResource(R.plurals.unread, talk.unread, talk.unread)
                Text(
                    "${talk.unread}", Modifier.padding(start = 12.dp).background(p.vein, CircleShape).widthIn(min = 24.dp).padding(horizontal = 7.dp, vertical = 2.dp).semantics { contentDescription = said },
                    color = p.onVessel, style = type.small.copy(fontWeight = type.strong.fontWeight), textAlign = TextAlign.Center,
                )
            }
        }
    }
}

/** What is wrong with the connection, in a bar across the screen. A connection that takes a moment is no news. */
@Composable
fun Status(live: Live) {
    val p = LocalPalette.current
    val now = when {
        live.connected -> if (live.live) null else R.string.getting
        live.failures > 0 -> R.string.not_connected
        else -> R.string.connecting
    }
    var shown by remember { mutableStateOf<Int?>(null) }
    // It keeps its words while it folds away.
    var words by remember { mutableStateOf(R.string.connecting) }
    LaunchedEffect(now) {
        if (now != null && shown == null) delay(700)
        if (now != null) words = now
        shown = now
    }
    AnimatedVisibility(shown != null) {
        Text(
            stringResource(words), Modifier.fillMaxWidth().background(p.ink).padding(horizontal = Edge, vertical = 7.dp).semantics { liveRegion = LiveRegionMode.Polite },
            color = p.ground, style = LocalType.current.small,
        )
    }
}
