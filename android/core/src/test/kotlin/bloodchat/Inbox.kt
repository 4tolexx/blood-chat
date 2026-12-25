package bloodchat

import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit.SECONDS
import kotlin.concurrent.thread

/** Stands in for an email service, as `conformance/mailbox.mjs` does for the other tests. */
class Inbox {
    private class Mail(val to: String, val text: String)
    private val service = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
    private val mails = LinkedBlockingQueue<Mail>()
    val port get() = service.localPort

    init { thread(isDaemon = true) { while (true) { val client = service.accept(); thread(isDaemon = true) { client.use(::serve) } } } }

    private fun serve(client: Socket) {
        val lines = client.getInputStream().bufferedReader()
        fun say(line: String) { client.getOutputStream().write("$line\r\n".encodeToByteArray()) }
        var to = ""
        say("220 stand-in")
        while (true) {
            val line = lines.readLine() ?: return
            if (line.startsWith("RCPT")) to = line.substringAfter('<').substringBefore('>')
            if (line == "DATA") {
                say("354 go on")
                mails += Mail(to, generateSequence { lines.readLine() }.takeWhile { it != "." }.joinToString("\n"))
            }
            if (line == "QUIT") return say("221 bye")
            say("250 ok")
        }
    }

    /** The token in the next link of this `kind` to `address`. Whatever came before it is thrown away. */
    fun link(address: String, kind: String): String {
        while (true) {
            val mail = checkNotNull(mails.poll(10, SECONDS)) { "no link came to $address" }
            if (mail.to == address) Regex("/#$kind=([0-9a-f]{64})").find(mail.text)?.let { return it.groupValues[1] }
        }
    }
}
