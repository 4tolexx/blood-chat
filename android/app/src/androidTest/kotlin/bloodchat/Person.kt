package bloodchat

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient

/** Someone else, on another phone, without a screen. */
class Person(val name: String = someName(), val password: String = "correct horse battery") {
    private val life = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val vault = MemoryVault()
    private val server = Server(BuildConfig.SERVER.toHttpUrl(), vault, OkHttpClient().fromAnywhere())
    val account = Account(server, Keys(NativeArgon2id), vault)
    val store = MemoryStore()
    val chat = Chat(name, store, OkHttpConnector(server), life, ended = {})
    val now get() = chat.state.value

    fun signUp() = apply { runBlocking { account.signUp(name, password) { true } } }
    fun logIn() = apply { runBlocking { account.logIn(name, password) } }
    fun connect() = apply { chat.start(); until("$name is connected") { now.live } }
    fun writes(to: String, body: String) = runBlocking { chat.send(to, body) }
    fun got() = store.all().map { it.body }
    fun leaves() = life.cancel()
    /** Deletes the account, which the app itself can't do yet. */
    fun deletes() = runBlocking {
        val settings = server.ask("login/start", """{"username":"$name"}""")
        fun part(key: String) = Regex("\"$key\":\"?([0-9a-f]+)").find(settings)!!.groupValues[1]
        val secret = Keys(NativeArgon2id).fromPassword(password, PasswordSettings(part("salt"), part("memory_kib").toLong(), part("passes").toLong())).secret
        server.ask("delete", """{"secret":"$secret"}""")
    }

    fun until(what: String, seconds: Int = 15, condition: () -> Boolean) = runBlocking {
        try { withTimeout(seconds * 1_000L) { while (!condition()) delay(20) } } catch (e: Exception) { throw AssertionError("Waited in vain until $what", e) }
    }
}
