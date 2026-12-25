package bloodchat

import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** A hacked server. Whatever it says, it learns nothing it could guess from, and nothing of its own is kept. */
class LyingServerTest {
    private val keys = Keys(NativeArgon2id)
    private val truth = keys.newAccountKey()
    private val password = keys.passwordFor("correct horse", truth, "ada", 2)
    private val recoveryKey = keys.newRecoveryKey()
    private val recovery = keys.recoveryFor(recoveryKey, truth, "ada", 2)
    private var settings = PasswordSettings(password.salt, password.memory_kib, password.passes)
    private var sealed = SealedKey(2, password.sealed_key)
    private var name = "ada"
    private val asked = CopyOnWriteArrayList<Pair<String, String>>()

    private val liar = MockWebServer().apply {
        dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                asked += path to (request.body?.utf8() ?: "")
                return when (path) {
                    "/login/start" -> MockResponse(body = Json.encodeToString(settings))
                    "/login" -> MockResponse(body = """{"id":1,"username":"$name","key_version":${sealed.key_version},"sealed_key":"${sealed.sealed_key}"}""", headers = okhttp3.Headers.headersOf("Set-Cookie", "session=abc; Path=/; HttpOnly"))
                    "/recover/start" -> MockResponse(body = Json.encodeToString(sealed))
                    "/recover", "/register" -> MockResponse(body = """{"id":1,"username":"$name"}""")
                    "/elsewhere" -> MockResponse(code = 307, headers = okhttp3.Headers.headersOf("Location", "http://localhost:1/"))
                    else -> MockResponse(code = 204)
                }
            }
        }
        start()
    }
    /** A phone that is full can't keep these. */
    private var fullFor = emptySet<String>()
    private val vault = object : MemoryVault() {
        override fun keepSession(token: String?) { if (token != null && "session" in fullFor) throw NotKept(); super.keepSession(token) }
        override fun keepKey(username: String, key: KeptKey) { if ("key" in fullFor) throw NotKept(); super.keepKey(username, key) }
    }
    private val server = Server(liar.url("/"), vault, OkHttpClient())
    private val account = Account(server, keys, vault)

    @After fun stop() = liar.close()

    private suspend fun caught(work: suspend () -> Unit) {
        try { work() } catch (_: BadServer) { return }
        fail("nothing was noticed")
    }

    @Test fun `the truth is accepted`() = runBlocking {
        account.logIn("ada", "correct horse")
        assertEquals(truth.toHexString(), vault.key("ada")!!.key.toHexString())
        assertEquals("abc", vault.session())
    }

    @Test fun `weak settings end it before a secret is sent`() = runBlocking {
        for (weak in listOf(settings.copy(memory_kib = 65_535), settings.copy(passes = 2), settings.copy(memory_kib = 1L shl 40))) {
            settings = weak
            caught { account.logIn("ada", "correct horse") }
        }
        assertEquals(setOf("/login/start"), asked.map { it.first }.toSet())
        assertNull(vault.session()); assertNull(vault.username())
    }

    @Test fun `a key for someone else ends the session again`() = runBlocking {
        sealed = SealedKey(2, keys.passwordFor("correct horse", truth, "bob", 2).sealed_key)
        caught { account.logIn("ada", "correct horse") }
        assertEquals("/logout", asked.last().first)
        assertNull(vault.session()); assertNull(vault.username())
    }

    @Test fun `another name in the answer is refused`() = runBlocking {
        name = "bob"
        caught { account.logIn("ada", "correct horse") }
        assertNull(vault.session()); assertNull(vault.username())
    }

    @Test fun `a key older than one we have seen is refused`() = runBlocking {
        val newer = KeptKey(keys.newAccountKey(), 3)
        vault.keepKey("ada", newer)
        caught { account.logIn("ada", "correct horse") }
        sealed = SealedKey(2, recovery.sealed_key)
        caught { account.recover("ada", recoveryKey, "a much newer password") { fail("no key may be shown"); true } }
        assertTrue(asked.none { it.first == "/recover" })
        assertEquals(newer.key.toHexString(), vault.key("ada")!!.key.toHexString())
    }

    @Test fun `answers that make no sense are refused`() = runBlocking {
        settings = settings.copy(salt = "zz")
        caught { account.logIn("ada", "correct horse") }
        name = "a\"b"
        settings = PasswordSettings(password.salt, password.memory_kib, password.passes)
        caught { account.logIn("ada", "correct horse") }
    }

    private suspend fun notKept(work: suspend () -> Unit) {
        try { work() } catch (_: NotKept) { return }
        fail("nobody was told")
    }

    @Test fun `a phone that can't keep the session doesn't blame the network`() = runBlocking {
        fullFor = setOf("session")
        notKept { account.logIn("ada", "correct horse") }
        assertEquals("it asks once", listOf("/login/start", "/login"), asked.map { it.first })
        assertNull(vault.session()); assertNull(vault.username())
    }

    @Test fun `a phone that can't keep the key leaves the session again`() = runBlocking {
        fullFor = setOf("key")
        notKept { account.logIn("ada", "correct horse") }
        assertEquals("/logout", asked.last().first)
        assertNull(vault.session()); assertNull(vault.username())
        notKept { account.signUp("ada", "correct horse battery") { true } }
        assertEquals(listOf("/register", "/logout"), asked.takeLast(2).map { it.first })
    }

    @Test fun `nothing follows the server elsewhere`() = runBlocking {
        try { server.ask("elsewhere", "{}"); fail("it did") } catch (e: Refused) { assertEquals("server_error", e.code) }
    }

    @Test fun `the server never gets the password or a recovery key`() = runBlocking {
        val shown = mutableListOf(recoveryKey)
        account.logIn("ada", "correct horse")
        sealed = SealedKey(2, recovery.sealed_key)
        account.recover("ada", recoveryKey, "a much newer password") { shown += it; true }
        account.signUp("ada", "another password") { shown += it; true }
        assertEquals(3, shown.size)
        val secrets = listOf("correct horse", "a much newer password", "another password", truth.toHexString(), vault.key("ada")!!.key.toHexString()) + shown + shown.map(::tidy)
        assertTrue(asked.any { it.first == "/recover" } && asked.any { it.first == "/register" })
        for ((path, body) in asked) for (secret in secrets) assertTrue(path, secret !in body)
    }
}
