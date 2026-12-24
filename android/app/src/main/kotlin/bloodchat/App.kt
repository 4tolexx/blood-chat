package bloodchat

import android.app.Application
import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient

/** Who is logged in on this phone. */
sealed interface Who {
    /** We haven't looked yet. It takes a moment to open the vault. */
    data object Unknown : Who
    data object Nobody : Who
    data class Someone(val name: String) : Who
}

/** Everything that exists once in the app, made here by hand. */
class App(context: Context, client: OkHttpClient) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val vault: Vault = KeystoreVault(context)
    val server = Server(BuildConfig.SERVER.toHttpUrl(), vault, client)
    val account = Account(server, Keys(NativeArgon2id), vault)

    private val someone = MutableStateFlow<Who>(Who.Unknown)
    val who: StateFlow<Who> = someone.asStateFlow()

    init { scope.launch(Dispatchers.IO) { look() } }

    /** Finds out who is logged in. Call it after anything that can change it. */
    fun look() {
        val name = vault.username()
        someone.value = if (name != null && vault.session() != null) Who.Someone(name) else Who.Nobody
    }
}

open class BloodChat : Application() {
    val app: App by lazy { App(this, client()) }
    protected open fun client(): OkHttpClient = OkHttpClient()

    override fun onCreate() {
        super.onCreate()
        app
    }
}
