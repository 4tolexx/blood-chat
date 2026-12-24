package bloodchat.ui

import android.util.Log
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import bloodchat.Line
import bloodchat.Session
import bloodchat.fits
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** How many messages are read at once as the person scrolls up. */
private const val PAGE = 100

/** One conversation. It lives as long as the session, so what is being written there outlives the screen. */
class ChatModel(private val session: Session, val peer: String) {
    val draft = TextFieldState()
    /** The last message couldn't be stored, and is back in the draft. */
    var failed by mutableStateOf(false)
        private set
    private val limit = MutableStateFlow(PAGE)

    /** Null until they are read. */
    @OptIn(ExperimentalCoroutinesApi::class)
    val lines: StateFlow<List<Line>?> = limit.flatMapLatest { session.store.lines(peer, it) }.stateIn(session.scope, SharingStarted.WhileSubscribed(5_000), null)
    val readByPeer: StateFlow<Long> = session.store.readByPeer(peer).stateIn(session.scope, SharingStarted.WhileSubscribed(5_000), 0)

    /** The person is near the oldest message on the screen. */
    fun earlier() {
        val stored = lines.value?.count { it is Line.Stored } ?: return
        if (stored >= limit.value) limit.value = stored + PAGE
    }

    fun send() {
        val body = draft.written.trim()
        if (body.isEmpty() || !fits(body)) return
        // At once, so that a second quick tap finds nothing to send.
        draft.clearText()
        failed = false
        session.scope.launch {
            try { session.chat.send(peer, body) } catch (e: CancellationException) { throw e } catch (e: Exception) {
                Log.w("BloodChat", "Can't store a message: ${e.javaClass.simpleName}")
                withContext(Dispatchers.Main) {
                    failed = true
                    if (draft.text.isEmpty()) draft.setTextAndPlaceCursorAtEnd(body)
                }
            }
        }
    }

    fun writing() { if (draft.text.isNotBlank()) session.chat.writing(peer) }
    fun seen() { session.scope.launch { session.chat.markRead(peer) } }
    fun remove(clientId: String) { session.scope.launch { session.store.remove(clientId) } }
}
