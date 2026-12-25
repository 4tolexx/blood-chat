package bloodchat

import java.io.IOException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** One connection, with the test as the server. */
class Wire(private val events: (LinkEvent) -> Unit) : Link {
    val sent = mutableListOf<JsonObject>()
    var closed = false
    override fun send(text: String) { check(!closed); sent += Json.parseToJsonElement(text).jsonObject }
    override fun close() { closed = true }
    fun happens(event: LinkEvent) = events(event)
    fun types() = sent.map { it.text("type") }
}

fun JsonObject.text(name: String) = getValue(name).jsonPrimitive.content
fun JsonObject.number(name: String) = getValue(name).jsonPrimitive.long

@OptIn(ExperimentalCoroutinesApi::class)
class ChatTest {
    private class Phone(val test: TestScope, val store: MemoryStore = MemoryStore(), jitter: Double = 1.0) {
        val wires = mutableListOf<Wire>()
        val openedAt = mutableListOf<Long>()
        var ended = 0
        var unconfirmed = 0
        val chat = Chat("ada", store, { events -> openedAt += test.currentTime; Wire(events).also { wires += it } }, test.backgroundScope,
            { test.currentTime }, { jitter }, { ended++ }, { unconfirmed++ })
        val wire get() = wires.last()
        val now get() = chat.state.value

        fun start() = apply { chat.start(); test.runCurrent() }
        fun happens(event: LinkEvent) { wire.happens(event); test.runCurrent() }
        fun open() = happens(LinkEvent.Open)
        fun says(text: String) = happens(LinkEvent.Text(text))
        fun after(ms: Long) { test.advanceTimeBy(ms); test.runCurrent() }
        fun message(id: Long, from: String = "ben", to: String = "ada", body: String = "m$id") =
            says("""{"type":"message","id":$id,"from":"$from","to":"$to","body":"$body","created_at":${id * 1000}}""")
        fun synced(last: Long = 0, more: Boolean = false) = says("""{"type":"sync_done","last_id":$last,"more":$more}""")
        fun ack(clientId: String, id: Long) = says("""{"type":"ack","client_id":"$clientId","id":$id,"created_at":${id * 1000}}""")
        /** Connected, with everything there. */
        fun live(last: Long = 0) = start().apply { open(); synced(last) }
        fun ids() = store.all().map { it.id }
    }

    private fun phone(jitter: Double = 1.0, store: MemoryStore = MemoryStore(), test: suspend TestScope.(Phone) -> Unit) = runTest { test(Phone(this, store, jitter)) }

    @Test fun `a page is stored in one go when it is complete`() = phone { p ->
        p.start().open()
        assertEquals(0, p.wire.sent.single().number("after_id"))
        p.message(3); p.message(5, from = "ada", to = "ben")
        assertEquals(emptyList<Long>(), p.ids())
        p.synced(5, more = true)
        assertEquals(listOf(listOf(3L, 5L) to 5L), p.store.pages)
        assertFalse(p.now.live)
        assertEquals(listOf(0L, 5L), p.wire.sent.map { it.number("after_id") })
        p.message(8); p.synced(9)
        assertEquals(listOf(3L, 5L, 8L), p.ids())
        assertEquals(9, p.store.syncedTo())
        assertTrue(p.now.live)
        assertEquals(listOf(false, true, false), p.store.talk("ben").map { it.mine })
        // From here on each message is stored as it comes.
        p.message(11)
        assertEquals(11, p.store.syncedTo())
    }

    @Test fun `half a page is asked for again`() = phone { p ->
        p.start().open(); p.message(3)
        p.happens(LinkEvent.Closed(null)); p.after(500); p.open()
        assertEquals(0, p.wire.sent.single().number("after_id"))
        p.message(3); p.message(4); p.synced(4)
        assertEquals(listOf(3L, 4L), p.ids())
    }

    /** ChatOrdersTest found this one: messages 7 and 8 come while an earlier question is still being repeated. */
    @Test fun `a new message during a sync doesn't hide the ones before it`() = phone { p ->
        p.live(5); p.chat.wake(); p.after(0)
        p.message(7); p.says("""{"type":"error","code":"try_again"}"""); p.after(1_500)
        assertEquals(5, p.wire.sent.last().number("after_id"))
        p.message(8)
        p.message(6); p.synced(6, more = true)
        assertEquals(6, p.wire.sent.last().number("after_id"))
        p.message(7); p.message(8); p.synced(8)
        assertEquals(listOf(6L, 7L, 8L), p.ids())
    }

    @Test fun `an ack never moves the place to sync from`() = phone { p ->
        p.live(5)
        p.chat.send("ben", "hello"); p.after(0)
        p.ack(p.wire.sent.last().text("client_id"), 9)
        assertEquals(listOf(9L), p.ids())
        assertEquals(5, p.store.syncedTo())
    }

    @Test fun `a message is stored before it is sent, and sent again with the same name before the sync`() = phone { p ->
        p.live()
        p.chat.send("Ben", "hello")
        val m = p.store.waiting().single()
        assertEquals("ben", m.peer)
        assertEquals("nothing is sent before it is stored", 1, p.wire.sent.size)
        p.after(0)
        assertEquals("hello", p.wire.sent.last().text("body"))
        assertEquals(m.clientId, p.wire.sent.last().text("client_id"))
        p.after(9_999)
        assertFalse(p.wire.closed)
        p.after(1)
        assertTrue(p.wire.closed)
        assertFalse(p.now.connected)
        p.after(500); p.open()
        assertEquals(listOf("send", "sync"), p.wire.types())
        assertEquals(m.clientId, p.wire.sent[0].text("client_id"))
        assertEquals("ben", p.wire.sent[0].text("to"))
    }

    @Test fun `messages written without a connection go out in their order`() = phone { p ->
        repeat(3) { p.chat.send("ben", "m$it") }
        p.start().open()
        assertEquals(listOf("m0", "m1", "m2"), p.wire.sent.dropLast(1).map { it.text("body") })
    }

    @Test fun `an ack and the same message in a sync make one message`() = phone { p ->
        p.live(); p.chat.send("ben", "hello"); p.after(0)
        val name = p.wire.sent.last().text("client_id")
        p.ack(name, 7)
        p.chat.wake(); p.after(0)
        p.message(7, from = "ada", to = "ben", body = "hello"); p.synced(7)
        p.ack(name, 7)
        assertEquals(listOf(7L), p.ids())
        assertEquals(emptyList<Unsent>(), p.store.waiting())
    }

    @Test fun `what the server can't do now is sent again`() = phone { p ->
        p.live(); p.chat.send("ben", "hello"); p.after(0)
        val name = p.wire.sent.last().text("client_id")
        for (code in listOf("try_again", "slow_down")) {
            val before = p.wire.sent.size
            p.says("""{"type":"error","code":"$code","client_id":"$name"}""")
            p.after(1_499); assertEquals(before, p.wire.sent.size)
            p.after(1); assertEquals(before + 1, p.wire.sent.size)
            assertEquals(name, p.wire.sent.last().text("client_id"))
        }
        assertEquals(null, p.store.waiting().single().failed)
    }

    @Test fun `a sync the server can't do now is asked for again`() = phone { p ->
        p.start().open()
        p.says("""{"type":"error","code":"try_again"}""")
        p.after(1_500)
        assertEquals(listOf("sync", "sync"), p.wire.types())
    }

    @Test fun `what the server refuses is marked and not sent again`() = phone { p ->
        p.live()
        for (code in listOf("no_such_user", "storage_full")) {
            p.chat.send("ben", code); p.after(0)
            p.says("""{"type":"error","code":"$code","client_id":"${p.wire.sent.last().text("client_id")}"}""")
        }
        assertEquals(listOf("no_such_user", "storage_full"), p.store.waiting().map { it.failed })
        p.after(9_999); assertFalse("nobody waits for an answer", p.wire.closed)
        p.happens(LinkEvent.Closed(1001)); p.after(500); p.open()
        assertEquals(listOf("sync"), p.wire.types())
    }

    /** Loses the connection and answers how long it takes until the next try. */
    private fun Phone.lose(code: Int? = null): Long {
        val before = wires.size
        val from = test.currentTime
        happens(LinkEvent.Closed(code))
        while (wires.size == before) after(5)
        return test.currentTime - from
    }

    @Test fun `waits between tries grow to half a minute, and half of each is random`() {
        val longest = listOf<Long>(500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000)
        phone(jitter = 1.0) { p -> p.start(); assertEquals(longest, longest.map { p.lose() }) }
        phone(jitter = 0.0) { p -> p.start(); assertEquals(longest.map { it / 2 }, longest.map { p.lose() }) }
    }

    @Test fun `silence for a minute brings a question, and no answer a new connection`() = phone { p ->
        p.live()
        p.after(59_999); assertEquals(1, p.wire.sent.size)
        p.after(1); assertEquals(listOf("sync", "sync"), p.wire.types())
        assertTrue("what we show is still complete", p.now.live)
        p.after(10_000)
        assertTrue(p.wire.closed); assertFalse(p.now.live)
    }

    @Test fun `a slow network has ten seconds to connect and ten more to answer`() = phone { p ->
        p.start(); p.after(9_000); p.open()
        p.after(9_000)
        assertFalse(p.wires[0].closed)
        p.synced(); assertTrue(p.now.live)
        assertEquals(1, p.wires.size)
    }

    @Test fun `a network that never connects is given up after ten seconds, and so is one that connects and says nothing`() = phone { p ->
        p.start(); p.after(9_999); assertFalse(p.wire.closed)
        p.after(1); assertTrue(p.wire.closed)
        p.after(500); p.after(9_000); p.open()
        p.after(9_999); assertFalse(p.wire.closed)
        p.after(1); assertTrue(p.wire.closed)
    }

    @Test fun `someone is offline three seconds after leaving, unless they are back`() = phone { p ->
        fun ben(online: Boolean) = p.says("""{"type":"presence","user":"ben","online":$online}""")
        p.live(); ben(true)
        ben(false); p.after(2_999); assertEquals(true, p.now.online["ben"])
        ben(true); p.after(5_000); assertEquals(true, p.now.online["ben"])
        ben(false); p.after(3_000); assertEquals(false, p.now.online["ben"])
        p.says("""{"type":"presence","user":"cy","online":false}""")
        assertEquals("someone who never was online has not just left", false, p.now.online["cy"])
        ben(true); p.happens(LinkEvent.Closed(null))
        assertEquals("without a connection we know nothing", emptyMap<String, Boolean>(), p.now.online)
    }

    @Test fun `writing is shown for five seconds or until the message`() = phone { p ->
        fun writes() = p.says("""{"type":"typing","from":"ben"}""")
        p.live(); writes(); assertEquals(setOf("ben"), p.now.typing)
        p.after(4_000); writes(); p.after(4_999); assertEquals(setOf("ben"), p.now.typing)
        p.after(1); assertEquals(emptySet<String>(), p.now.typing)
        writes(); p.message(1); assertEquals(emptySet<String>(), p.now.typing)
    }

    @Test fun `our writing is told every three seconds, and only to someone online`() = phone { p ->
        fun told() = p.wire.types().count { it == "typing" }
        p.live()
        p.chat.writing("ben"); p.after(0); assertEquals(0, told())
        p.says("""{"type":"presence","user":"ben","online":true}""")
        p.chat.writing("ben"); p.chat.writing("ben"); p.after(0); assertEquals(1, told())
        p.after(2_999); p.chat.writing("ben"); p.after(0); assertEquals(1, told())
        p.after(1); p.chat.writing("ben"); p.after(0); assertEquals(2, told())
        // The next word after a message is news.
        p.chat.send("ben", "hello"); p.chat.writing("ben"); p.after(0); assertEquals(3, told())
    }

    @Test fun `a session that is over ends the chat once`() {
        for (end in listOf(LinkEvent.Closed(4001), LinkEvent.NotLoggedIn)) phone { p ->
            p.start(); p.happens(end); p.happens(end)
            p.chat.start(); p.chat.wake(); p.after(120_000)
            assertEquals(1, p.ended)
            assertEquals(1, p.wires.size)
        }
    }

    @Test fun `a refused connection is told each time, and tried again`() = phone { p ->
        p.start(); p.happens(LinkEvent.Unconfirmed)
        assertEquals(1, p.unconfirmed)
        p.after(500); p.happens(LinkEvent.Unconfirmed)
        assertEquals(2, p.unconfirmed); assertEquals(0, p.ended)
        p.after(1_000); p.open(); p.synced()
        assertEquals(true, p.now.live)
    }

    @Test fun `too many connections only means waiting longer`() = phone { p ->
        p.start()
        assertEquals(listOf<Long>(500, 1_000, 2_000), List(3) { p.open(); p.lose(1013) })
        assertEquals(0, p.ended)
    }

    @Test fun `a read position is told again after a lost connection`() = phone { p ->
        p.live(); p.message(4); p.message(6)
        p.chat.markRead("ben"); p.after(0)
        assertEquals(6, p.wire.sent.last().number("up_to"))
        p.happens(LinkEvent.Closed(null)); p.after(500); p.open()
        assertEquals(listOf("sync"), p.wire.types())
        p.synced(6)
        assertEquals(listOf("sync", "read"), p.wire.types())
        p.says("""{"type":"read","by":"ada","from":"ben","up_to":6}""")
        p.happens(LinkEvent.Closed(null)); p.after(500); p.open(); p.synced(6)
        assertEquals("the server knows", listOf("sync"), p.wire.types())
        p.chat.markRead("ben"); p.after(0)
        assertEquals("nothing new was read", listOf("sync"), p.wire.types())
    }

    @Test fun `a read position never goes back`() = phone { p ->
        p.live()
        for (to in listOf(9, 4)) {
            p.says("""{"type":"read","by":"ben","from":"ada","up_to":$to}""")
            p.says("""{"type":"read","by":"ada","from":"ben","up_to":$to}""")
        }
        val now = p.store.positions().getValue("ben")
        assertEquals(listOf(9L, 9L, 9L), listOf(now.read, now.reported, now.readByPeer))
    }

    @Test fun `what we don't know is ignored`() = phone { p ->
        p.live()
        p.says("""{"type":"party","id":"not a number","from":5}""")
        p.says("""{"type":"message","id":2,"from":"ben","to":"ada","body":"hi","created_at":1,"colour":{"a":[1]}}""")
        assertEquals(listOf(2L), p.ids())
        assertEquals(1, p.wires.size)
    }

    @Test fun `what can't be read ends the connection, and we try again`() {
        for (broken in listOf("{", "[]", "7", """{"id":1}""", """{"type":"message","id":2}""", """{"type":"ack","client_id":"x","id":"y","created_at":1}""")) phone { p ->
            p.live(); p.says(broken)
            assertTrue(broken, p.wire.closed); assertFalse(broken, p.now.connected)
            p.after(500)
            assertEquals(broken, 2, p.wires.size)
        }
    }

    @Test fun `a phone that can't store a page asks for it again, ever more slowly`() {
        val full = object : MemoryStore() {
            var broken = true
            override suspend fun arrived(messages: List<Message>, syncedTo: Long) { if (broken) throw IOException("disk full"); super.arrived(messages, syncedTo) }
        }
        phone(store = full) { p ->
            p.start()
            for (wait in listOf<Long>(500, 1_000, 2_000)) { p.open(); p.message(1); p.synced(1); assertTrue(p.wire.closed); p.after(wait) }
            full.broken = false
            p.open(); p.message(1); p.synced(1)
            assertEquals(listOf(1L), p.ids()); assertTrue(p.now.live)
        }
    }

    @Test fun `stopping closes the connection and starting opens a new one`() = phone { p ->
        p.live(); p.chat.stop(); p.after(0)
        assertTrue(p.wire.closed)
        p.chat.wake(); p.after(60_000); assertEquals(1, p.wires.size)
        p.chat.start(); p.after(0); assertEquals(2, p.wires.size)
        // Late news from the old connection is nobody's.
        p.wires[0].happens(LinkEvent.Closed(4001)); p.after(0)
        assertEquals(0, p.ended)
    }

    @Test fun `another network means a new connection at once`() = phone { p ->
        p.live(); p.chat.send("ben", "hello"); p.after(0)
        p.chat.moved(); p.after(0)
        assertTrue("the old one leads nowhere", p.wires[0].closed)
        assertEquals(2, p.wires.size)
        p.open()
        assertEquals(listOf("send", "sync"), p.wire.types())
        // Also in the middle of a long wait, and only when we want a connection at all.
        repeat(6) { p.lose() }; p.happens(LinkEvent.Closed(null))
        val before = p.wires.size
        p.chat.moved(); p.after(0); assertEquals(before + 1, p.wires.size)
        assertEquals("the old network's failures don't count", 500, p.lose())
        p.chat.stop(); p.chat.moved(); p.after(60_000); assertEquals(before + 2, p.wires.size)
    }

    @Test fun `waking doesn't wait for the next try`() = phone { p ->
        p.start(); repeat(6) { p.lose() }
        p.happens(LinkEvent.Closed(null)); val before = p.wires.size
        p.chat.wake(); p.after(0)
        assertEquals(before + 1, p.wires.size)
        p.open(); p.synced(); p.after(40_000)
        assertEquals("the wait that was running is over too", before + 1, p.wires.size)
        assertFalse(p.wire.closed)
    }
}
