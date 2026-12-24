package bloodchat

import kotlin.random.Random
import kotlin.time.Duration.Companion.minutes
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

private const val PAGE = 3

/** Can be cancelled by itself, and ends with the test at the latest. */
private fun CoroutineScope.part() = CoroutineScope(coroutineContext + Job(coroutineContext[Job]))

/** A server that follows PROTOCOL.md as slowly and unkindly as it allows, on a network that loses connections. */
@OptIn(ExperimentalCoroutinesApi::class)
private class StandIn(private val test: TestScope, private val random: Random) {
    class Stored(val id: Long, val from: String, val clientId: String, val to: String, val body: String)

    val messages = mutableListOf<Stored>()
    /** Trouble ends at some point, or nobody could tell what was lost from what is late. */
    var calm = false
    private var lastId = 0L
    private val lines = mutableListOf<Line>()
    var resent = 0
    var cuts = 0

    /** What two ends say arrives in order, after a while, until the connection is cut. Then the rest is gone. */
    inner class Line(val who: String, private val events: (LinkEvent) -> Unit) : Link {
        private var cut = false
        private var silent = false
        var live = false
        private val delays = test.backgroundScope.part()
        private var upFree = 0L
        private var downFree = 0L

        private fun later(up: Boolean, work: () -> Unit) {
            val now = test.currentTime
            val at = maxOf(now + if (calm) 5 else random.nextLong(1, 400), if (up) upFree else downFree)
            if (up) upFree = at else downFree = at
            delays.launch { delay(at - now); if (!cut && !silent) work() }
        }

        fun tell(type: String, vararg fields: Pair<String, Any>) {
            val text = buildJsonObject {
                put("type", type)
                for ((name, value) in fields) put(name, when (value) { is Number -> JsonPrimitive(value); is Boolean -> JsonPrimitive(value); else -> JsonPrimitive("$value") })
            }.toString()
            later(up = false) { events(LinkEvent.Text(text)) }
        }

        fun tell(m: Stored) = tell("message", "id" to m.id, "from" to m.from, "to" to m.to, "body" to m.body, "created_at" to m.id)

        fun opens() = later(up = false) { events(LinkEvent.Open) }

        override fun send(text: String) = later(up = true) { hear(this, Json.parseToJsonElement(text).jsonObject) }
        override fun close() { cut = true; lines -= this; delays.cancel() }

        /** The server notices at once. The other end is told, or finds out for itself. */
        fun lose() {
            if (cut || silent) return
            cuts++
            lines -= this
            if (random.nextBoolean()) { silent = true; return }
            cut = true
            delays.launch { delay(random.nextLong(1, 50)); events(LinkEvent.Closed(null)) }
        }
    }

    fun connect(who: String, events: (LinkEvent) -> Unit): Link = Line(who, events).also { lines += it; it.opens() }

    fun trouble() { lines.randomOrNull(random)?.lose() }

    private fun hear(line: Line, said: JsonObject) {
        when (said.text("type")) {
            "sync" -> {
                if (!calm && random.nextInt(12) == 0) return line.tell("error", "code" to listOf("try_again", "slow_down").random(random))
                val rest = messages.filter { it.id > said.number("after_id") && (it.from == line.who || it.to == line.who) }
                val page = rest.take(PAGE)
                page.forEach(line::tell)
                line.live = rest.size <= PAGE
                line.tell("sync_done", "last_id" to (page.lastOrNull()?.id ?: said.number("after_id")), "more" to !line.live)
            }
            "send" -> {
                val name = said.text("client_id")
                if (!calm && random.nextInt(12) == 0) return line.tell("error", "code" to "try_again", "client_id" to name)
                val known = messages.find { it.from == line.who && it.clientId == name }
                if (known != null) resent++
                val m = known ?: Stored(lastId + random.nextLong(1, 4), line.who, name, said.text("to"), said.text("body")).also {
                    lastId = it.id
                    messages += it
                    for (other in lines) if (other !== line && other.live && (other.who == it.to || other.who == it.from)) other.tell(it)
                }
                line.tell("ack", "client_id" to name, "id" to m.id, "created_at" to m.id)
                if (random.nextInt(6) == 0) line.tell("ack", "client_id" to name, "id" to m.id, "created_at" to m.id)
            }
        }
    }
}

/**
 * Two people write to each other while connections are lost, answers come late or twice, and the app is ended at
 * any point and opened again on what it had stored. In the end both have to have every message once.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatOrdersTest {
    private class Seen { var resent = 0; var cuts = 0; var restarts = 0; var messages = 0 }

    private suspend fun TestScope.run(seed: Int, seen: Seen, newStore: (suspend () -> Unit) -> MemoryStore) {
        val random = Random(seed)
        val server = StandIn(this, random)

        class Person(val name: String, val other: String) {
            var calm = false
            val store = newStore { if (!calm && random.nextInt(3) == 0) delay(random.nextLong(1, 60)) }
            val wrote = mutableListOf<String>()
            private lateinit var life: CoroutineScope
            private lateinit var chat: Chat

            fun begin() {
                life = backgroundScope.part()
                chat = Chat(name, store, { server.connect(name, it) }, life, { currentTime }, random::nextDouble, { throw AssertionError("nobody logged out") })
                chat.start()
            }

            fun kill() = life.cancel()
            suspend fun write() { val body = "$name ${wrote.size}"; chat.send(other, body); wrote += body }
            fun wake() = chat.wake()
        }

        val people = listOf(Person("ada", "ben"), Person("ben", "ada"))
        people.forEach { it.begin() }
        repeat(random.nextInt(10, 40)) {
            delay(random.nextLong(0, 900))
            val p = people.random(random)
            when (random.nextInt(10)) {
                in 0..4 -> p.write()
                in 5..6 -> server.trouble()
                7 -> p.wake()
                else -> { p.kill(); seen.restarts++; delay(random.nextLong(0, 2_000)); p.begin() }
            }
        }
        server.calm = true
        people.forEach { it.calm = true }
        delay(180_000)

        val all = server.messages.map { it.id to it.body }
        for (p in people) {
            assertEquals("seed $seed, ${p.name}: unsent", emptyList<Unsent>(), p.store.waiting())
            assertEquals("seed $seed, ${p.name}", all, p.store.all().map { it.id to it.body })
            assertEquals("seed $seed, ${p.name} wrote", p.wrote, all.map { it.second }.filter { it.startsWith(p.name) }.sortedBy { it.substringAfter(' ').toInt() })
            assertTrue("seed $seed", p.store.all().all { it.mine == it.body.startsWith(p.name) && it.peer == p.other })
        }
        people.forEach { it.kill() }
        seen.resent += server.resent; seen.cuts += server.cuts; seen.messages += all.size
    }

    @Test fun `every message arrives once, whatever happens`() {
        val seen = Seen()
        for (seed in 0 until 2_000) runTest(timeout = 1.minutes) { run(seed, seen) { MemoryStore(it) } }
        println("${seen.messages} messages, ${seen.cuts} lost connections, ${seen.restarts} restarts, ${seen.resent} messages sent again")
        assertTrue("the runs were too easy", seen.resent > 1_000 && seen.cuts > 1_000 && seen.restarts > 1_000)
    }

    @Test fun `it notices when an ack moves the place to sync from`() {
        var caught = 0
        for (seed in 0 until 200) try {
            runTest(timeout = 1.minutes) {
                run(seed, Seen()) { pause ->
                    object : MemoryStore(pause) {
                        override suspend fun acked(clientId: String, id: Long, at: Long) { super.acked(clientId, id, at); arrived(emptyList(), id) }
                    }
                }
            }
        } catch (_: AssertionError) { caught++ }
        println("The planted mistake was caught in $caught of 200 runs")
        assertTrue(caught > 0)
    }
}
