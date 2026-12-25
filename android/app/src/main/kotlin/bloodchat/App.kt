package bloodchat

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient

/** Who is logged in on this phone. */
sealed interface Who {
    /** We haven't looked yet. It takes a moment to open the vault. */
    data object Unknown : Who
    /** `last` is whose session ended without them asking for it, with `unsent` messages still waiting. */
    data class Nobody(val last: String? = null, val unsent: Int = 0) : Who
    data class Someone(val session: Session) : Who
    /** Someone who is logged in, but has to confirm an email address before anything else. */
    data class Confirming(val name: String) : Who
    /** The phone couldn't open what it has stored, perhaps because it is full. */
    data object Stuck : Who
}

/** Everything that exists once in the app, made here by hand. */
class App(internal val context: Context, client: OkHttpClient) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val vault: Vault = KeystoreVault(context)
    val server = Server(BuildConfig.SERVER.toHttpUrl(), vault, client)
    val account = Account(server, Keys(NativeArgon2id), vault)
    /** How long the connection stays after the app has left the screen. */
    internal var lingerMs = 30_000L

    private val someone = MutableStateFlow<Who>(Who.Unknown)
    val who: StateFlow<Who> = someone.asStateFlow()
    /** One change of person at a time. */
    private val changing = Mutex()
    @Volatile private var visible = false
    /** The person is logging out, so the end of the session is no news. */
    @Volatile private var loggingOut = false

    init {
        scope.launch { look() }
        context.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            private var last: Network? = null
            override fun onAvailable(network: Network) {
                val before = last
                last = network
                if (before == null) current()?.chat?.wake() else if (before != network) current()?.chat?.moved()
            }
        })
    }

    private fun current() = (someone.value as? Who.Someone)?.session

    /** Finds out who is logged in. Call it after logging in, with what the server said about their address. */
    suspend fun look(mustConfirm: Boolean = false) = changing.withLock {
        val name = withContext(Dispatchers.IO) { vault.username()?.takeIf { vault.session() != null } }
        val before = current()
        if (name != null && name == before?.me) return@withLock
        before?.close()
        before?.store?.close()
        someone.value = if (name == null) {
            // The app may have ended while it was forgetting someone.
            RoomStore.deleteMessages(context)
            Who.Nobody()
        } else if (mustConfirm) Who.Confirming(name) else try {
            Who.Someone(Session.open(this, name))
        } catch (e: CancellationException) { throw e } catch (e: Exception) {
            Log.w("BloodChat", "Can't open the store: ${e.javaClass.simpleName}")
            Who.Stuck
        }
        if (visible) current()?.foreground()
    }

    /** Ends the session here and on the server. Messages that weren't sent are gone. */
    suspend fun logOut() {
        val session = current() ?: return
        loggingOut = true
        try {
            // The end of the connection can arrive when the answer doesn't, and says the same.
            try { account.logOut() } catch (e: Refused) { if (!session.over) throw e }
            finish(session, asked = true)
        } finally { loggingOut = false }
    }

    /** The server ended the session. It says so from inside the session, which can't wait for its own end. */
    internal fun ended(session: Session) {
        session.over = true
        scope.launch { if (!loggingOut) finish(session, asked = false) }
    }

    /** The server refused the connection. Asks it why, because something on the way can refuse one, too. */
    internal fun unconfirmed(session: Session) {
        scope.launch {
            val user = try { server.me() } catch (_: Refused) { null } catch (_: BadServer) { null }
            if (user?.must_confirm != true) return@launch
            changing.withLock {
                if (current() !== session) return@withLock
                session.close()
                session.store.close()
                someone.value = Who.Confirming(session.me)
            }
        }
    }

    /** Whether the person has opened the link meanwhile, perhaps on another device. Goes on if so. */
    suspend fun lookAgain() {
        val user = server.me()
        if (user?.must_confirm == true || someone.value !is Who.Confirming) return
        if (user == null) vault.erase()
        look()
    }

    /** Logs out someone who hasn't confirmed their address. */
    suspend fun leave() { account.logOut(); look() }

    private suspend fun finish(session: Session, asked: Boolean) = withContext(NonCancellable) {
        changing.withLock {
            if (current() !== session) return@withLock
            session.close()
            vault.erase()
            val unsent = try { if (asked) 0 else session.store.outbox().size } catch (_: Exception) { 0 }
            session.store.forget(outboxToo = unsent == 0)
            someone.value = Who.Nobody(session.me.takeIf { !asked }, unsent)
        }
    }

    fun foreground() { visible = true; current()?.foreground() }
    fun background() { visible = false; current()?.background() }
}

open class BloodChat : Application() {
    val app: App by lazy { App(this, client()) }
    protected open fun client(): OkHttpClient = OkHttpClient()

    override fun onCreate() {
        super.onCreate()
        app
    }
}
