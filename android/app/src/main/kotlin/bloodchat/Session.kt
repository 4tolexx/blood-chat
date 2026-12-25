package bloodchat

import android.util.Log
import bloodchat.ui.ChatModel
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** One person logged in on this phone: their messages, their connection and what they were writing. */
class Session private constructor(private val app: App, val me: String, val store: RoomStore) {
    private val life = SupervisorJob()
    // A phone without space can't store or read. That shouldn't end the app, and the log gets the kind of trouble only.
    val scope = CoroutineScope(life + Dispatchers.Default + CoroutineExceptionHandler { _, e -> Log.w("BloodChat", "Failed: ${e.javaClass.simpleName}") })
    val chat = Chat(me, store, OkHttpConnector(app.server), scope, ended = { app.ended(this) }, unconfirmed = { app.unconfirmed(this) })
    /** Null until they are read. */
    val talks: StateFlow<List<Talk>?> = store.talks().stateIn(scope, SharingStarted.WhileSubscribed(5_000), null)
    private val models = HashMap<String, ChatModel>()
    private var leaving: Job? = null
    /** The server has ended it. */
    @Volatile var over = false

    /** The conversation with `peer`, with what was written there and not sent yet. From the main thread. */
    fun with(peer: String): ChatModel = models.getOrPut(peer) { ChatModel(this, peer) }

    /** The app is on the screen. */
    @Synchronized fun foreground() {
        leaving?.cancel(); leaving = null
        chat.start()
        chat.wake()
    }

    /** It isn't any more. Someone who only looks at something else for a moment stays connected. */
    @Synchronized fun background() {
        leaving?.cancel()
        leaving = scope.launch { delay(app.lingerMs); chat.stop() }
    }

    /** Nothing of this session touches the store after this. */
    suspend fun close() {
        chat.stop()
        life.cancelAndJoin()
    }

    companion object { suspend fun open(app: App, me: String) = Session(app, me, RoomStore.open(app.context, me)) }
}
