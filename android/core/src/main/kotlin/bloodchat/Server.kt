package bloodchat

import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

private val JSON = "application/json".toMediaType()
/** Over HTTPS the server uses the `__Host-` name, which binds the cookie to exactly this host. */
private fun cookieName(base: HttpUrl) = if (base.isHttps) "__Host-session" else "session"

/** What the server says may grow: see PROTOCOL.md. */
internal val json = Json { ignoreUnknownKeys = true }

/** Reads an answer. What can't be read isn't repeated in the error, because it could hold a key. */
internal fun <T> read(what: DeserializationStrategy<T>, text: String): T =
    try { json.decodeFromString(what, text) } catch (_: SerializationException) { throw BadServer("an answer we can't read") }

/** The server said no, or we did before asking it. `code` says why: PROTOCOL.md has the server's, and
    ours are `offline`, `short_password`, `common_password` and `bad_recovery_key`. Of the server's, `email_required` and
    `bad_email` can come from us, too. */
class Refused(val code: String) : Exception(code)

/** With `must_confirm`, this person can't chat before they confirm an email address. */
@Serializable data class User(val id: Long, val username: String, val must_confirm: Boolean = false)

/** The confirmed address, and the one that waits to be confirmed. Each can be "". */
@Serializable data class Addresses(val email: String, val asked: String)

@Serializable private class Ways(val email: Boolean)

@Serializable private class Problem(val code: String)

/** Requests to the server at `base`. The session goes with each of them, and comes from the vault. */
class Server(val base: HttpUrl, private val vault: Vault, client: OkHttpClient) {
    private val cookies = object : CookieJar {
        override fun loadForRequest(url: HttpUrl): List<Cookie> {
            val token = vault.session()
            if (token == null || url.host != base.host || url.port != base.port) return emptyList()
            return listOf(Cookie.Builder().name(cookieName(base)).value(token).hostOnlyDomain(base.host).build())
        }

        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
            val session = cookies.lastOrNull { it.name == cookieName(base) } ?: return
            vault.keepSession(session.value.takeIf { it.isNotEmpty() && session.expiresAt > System.currentTimeMillis() })
        }
    }

    /** For the WebSocket, which needs the same session. Nothing here follows the server to another address. It says
        what it is, for the list of sessions on the page. */
    val client: OkHttpClient = client.newBuilder().addInterceptor { it.proceed(it.request().newBuilder().header("User-Agent", "BloodChat-Android").build()) }.cookieJar(cookies).followRedirects(false).followSslRedirects(false).build()

    /** Sends JSON and answers what came back, which is empty for 204. Throws `NotKept` when the answer brought a
        session and the vault couldn't keep it. */
    suspend fun ask(path: String, body: String): String = call(path, body.toRequestBody(JSON))

    /** Ends the session. */
    suspend fun logOut() { call("logout", ByteArray(0).toRequestBody()) }

    /** Whose session this is, or null when there is none any more. */
    suspend fun me(): User? =
        try { read(User.serializer(), call("me", null)) } catch (e: Refused) { if (e.code == "not_logged_in") null else throw e }

    /** Whether this server sends email. Then everyone needs an address. */
    suspend fun sendsEmail(): Boolean = read(Ways.serializer(), call("ways", null)).email

    suspend fun addresses(): Addresses = read(Addresses.serializer(), call("email", null))

    private suspend fun call(path: String, body: RequestBody?): String {
        val request = Request.Builder().url(base.newBuilder().addPathSegments(path).build()).apply { if (body != null) post(body) }.build()
        val (code, text) = try { client.newCall(request).answer() } catch (e: NotKept) { throw e } catch (_: IOException) { throw Refused("offline") }
        if (code in 200..299) return text
        val problem = try { json.decodeFromString(Problem.serializer(), text).code } catch (_: SerializationException) { "server_error" }
        throw Refused(problem)
    }
}

private suspend fun Call.answer(): Pair<Int, String> = suspendCancellableCoroutine { waiting ->
    waiting.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) = waiting.resumeWithException(e)
        override fun onResponse(call: Call, response: Response) {
            val got = try { response.use { it.code to it.body.string() } } catch (e: IOException) { return waiting.resumeWithException(e) }
            waiting.resume(got)
        }
    })
}
