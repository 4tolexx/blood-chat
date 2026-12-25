package bloodchat

import android.app.Application
import android.content.Context
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.AndroidJUnitRunner
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.util.concurrent.CopyOnWriteArrayList
import javax.net.SocketFactory
import kotlin.random.Random
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient

/** Each request comes from another address, because the server limits what one may do. */
fun OkHttpClient.fromAnywhere(): OkHttpClient = newBuilder().addInterceptor {
    it.proceed(it.request().newBuilder().header("X-Forwarded-For", "10." + List(3) { Random.nextInt(256) }.joinToString(".")).build())
}.build()

/** The app's network, which can be gone. `adb reverse` works without one, so turning off the phone's doesn't help. */
object Network : SocketFactory() {
    private val open = CopyOnWriteArrayList<Socket>()
    @Volatile var down = false
        set(value) { field = value; if (value) { open.forEach { it.close() }; open.clear() } }

    /** Leads to the other server of check.sh, which sends email. */
    @Volatile var withEmail = false
        set(value) { if (field != value) { open.forEach { it.close() }; open.clear() }; field = value }

    override fun createSocket(): Socket { if (down) throw IOException("no network"); return Led().also { open += it } }
    override fun createSocket(host: String, port: Int): Socket = throw UnsupportedOperationException()
    override fun createSocket(host: String, port: Int, from: InetAddress, fromPort: Int): Socket = throw UnsupportedOperationException()
    override fun createSocket(host: InetAddress, port: Int): Socket = throw UnsupportedOperationException()
    override fun createSocket(host: InetAddress, port: Int, from: InetAddress, fromPort: Int): Socket = throw UnsupportedOperationException()
}

private class Led : Socket() {
    override fun connect(to: SocketAddress, timeout: Int) =
        super.connect(if (Network.withEmail) InetSocketAddress((to as InetSocketAddress).address, EMAIL_SERVER) else to, timeout)
}
private const val EMAIL_SERVER = 3001
/** Answers with the token of the next link that was sent to an address. */
const val LINKS = 3002

class TestApplication : BloodChat() {
    override fun client(): OkHttpClient = super.client().newBuilder().socketFactory(Network).build().fromAnywhere()
}

class TestRunner : AndroidJUnitRunner() {
    override fun newApplication(loader: ClassLoader, name: String, context: Context): Application =
        super.newApplication(loader, TestApplication::class.java.name, context)
}

val app: App get() = (InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as BloodChat).app

/** The phone as it comes out of the box. */
fun startFresh() = runBlocking { Network.down = false; Network.withEmail = false; app.vault.erase(); app.look() }

fun someName() = "t" + List(16) { "abcdefghijklmnopqrstuvwxyz0123456789".random() }.joinToString("")
