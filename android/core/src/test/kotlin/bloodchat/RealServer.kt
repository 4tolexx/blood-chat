package bloodchat

import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit.SECONDS
import kotlin.random.Random
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.rules.ExternalResource

private val PROJECT = File("../..").canonicalFile

/** The Blood server itself, on a free port and with a database that goes away afterwards. */
class RealServer : ExternalResource() {
    private val folder: File = Files.createTempDirectory("bloodchat").toFile()
    private var process: Process? = null
    private var port = 0
    lateinit var url: HttpUrl private set

    override fun before() = start()

    fun start() {
        val program = PROJECT.resolve("blood_chat")
        check(program.canExecute()) { "There is no server to test with. Run `blood build` in $PROJECT first." }
        val log = folder.resolve("server.log")
        process = ProcessBuilder(program.path).directory(PROJECT).redirectErrorStream(true).redirectOutput(log)
            .apply { environment() += mapOf("PORT" to "$port", "DATABASE" to folder.resolve("chat.db").path) }.start()
        val heard = Regex("listening on (http\\S+)")
        val until = System.nanoTime() + SECONDS.toNanos(10)
        while (true) {
            val found = heard.find(log.readText())
            if (found != null) { url = found.groupValues[1].toHttpUrl(); break }
            check(process!!.isAlive && System.nanoTime() < until) { "The server didn't start: ${log.readText()}" }
            Thread.sleep(10)
        }
        // A server that comes back has to be where its clients look for it.
        port = url.port
    }

    /** As `kill -9` does. */
    fun kill() { process!!.destroyForcibly().waitFor() }

    override fun after() {
        kill()
        folder.deleteRecursively()
    }

    /** Runs the page's side of an account, and answers what it printed. */
    fun otherClient(vararg what: String): List<String> {
        val node = ProcessBuilder("node", PROJECT.resolve("android/other-client.mjs").path, what[0], url.toString().trimEnd('/'), *what.drop(1).toTypedArray())
            .redirectErrorStream(true).start()
        val said = node.inputStream.bufferedReader().readText()
        check(node.waitFor() == 0) { said }
        return said.trim().lines()
    }
}

/** A client with an address of its own, because the server limits what one address may do. */
fun someone(): OkHttpClient {
    val address = "10." + List(3) { Random.nextInt(256) }.joinToString(".")
    return OkHttpClient.Builder().addInterceptor { it.proceed(it.request().newBuilder().header("X-Forwarded-For", address).build()) }.build()
}

fun someName() = "t" + List(16) { "abcdefghijklmnopqrstuvwxyz0123456789".random() }.joinToString("")

class MemoryVault : Vault {
    private var token: String? = null
    private var kept: Pair<String, KeptKey>? = null
    override fun session() = token
    override fun keepSession(token: String?) { this.token = token }
    override fun key(username: String) = kept?.takeIf { it.first == username }?.second
    override fun keepKey(username: String, key: KeptKey) { kept = username to key }
    override fun username() = kept?.first
    override fun erase() { token = null; kept = null }
}
