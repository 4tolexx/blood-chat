package bloodchat

import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.net.UnknownServiceException
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit.SECONDS
import kotlin.system.measureTimeMillis
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** What everything else is built on: Rust, OkHttp and Android's network rules, against the real server. */
@RunWith(AndroidJUnit4::class)
class UnknownsTest {
    private val http = OkHttpClient()

    @Test fun argon2idGivesTheSameHashAsEverywhere() {
        lateinit var hash: ByteArray
        val ms = measureTimeMillis {
            hash = NativeArgon2id.hash("correct horse".encodeToByteArray(), "0123456789abcdef".encodeToByteArray(), 65_536, 3)
        }
        Log.i("UnknownsTest", "Argon2id with 64 MiB took $ms ms")
        assertEquals("92599c67f23f1d9dce9b6f0cfb5a9b18ce110336de00799947472465edd9e49a", hash.toHexString())
    }

    @Test fun registersAndSendsAMessage() {
        val name = "u" + UUID.randomUUID().toString().replace("-", "").take(20)
        // The server can't check keys, so well-formed bytes are enough here.
        val (salt, secret, sealed) = listOf(16, 32, 60).map { "ab".repeat(it) }
        val body = """{"username":"$name","password":{"salt":"$salt","memory_kib":65536,"passes":3,"secret":"$secret","sealed_key":"$sealed"},"recovery":{"secret":"${"cd".repeat(32)}","sealed_key":"$sealed"}}"""
        val cookie = http.newCall(Request.Builder().url("${BuildConfig.SERVER}/register").post(body.toRequestBody("application/json".toMediaType())).build())
            .execute().use {
                assertEquals(it.body.string(), 201, it.code)
                it.headers("Set-Cookie").first().substringBefore(";")
            }

        val heard = LinkedBlockingQueue<String>()
        val socket = http.newWebSocket(Request.Builder().url("${BuildConfig.SERVER}/ws").header("Cookie", cookie).build(), object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) { heard.add(text) }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { heard.add("failed: $t ${response?.code}") }
        })
        socket.send("""{"type":"sync","after_id":0}""")
        assertTrue(heard.poll(5, SECONDS)!!.contains("\"sync_done\""))
        socket.send("""{"type":"send","client_id":"first","to":"$name","body":"hello"}""")
        val ack = heard.poll(5, SECONDS)!!
        assertTrue(ack, ack.contains("\"ack\"") && ack.contains("\"first\""))
        socket.close(1000, null)
    }

    @Test fun androidRefusesHttpToAnyoneElse() {
        for (host in listOf("example.com", "127.0.0.1", "10.0.2.2")) {
            assertThrows(UnknownServiceException::class.java) { http.newCall(Request.Builder().url("http://$host/").build()).execute() }
        }
    }
}
