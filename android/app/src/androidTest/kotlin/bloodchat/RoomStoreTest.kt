package bloodchat

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RoomStoreTest : StoreContract() {
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val opened = mutableListOf<RoomStore>()

    @Before fun empty() = clean()
    @After fun clean() { opened.forEach { it.close() }; opened.clear(); files().forEach { it.delete() } }

    private fun files() = context.getDatabasePath("x").parentFile!!.listFiles().orEmpty().filter { it.name.startsWith("messages-") || it.name.startsWith("outbox-") }

    override suspend fun open() = open("ada")
    private suspend fun open(me: String): RoomStore { opened.forEach { it.close() }; opened.clear(); return RoomStore.open(context, me).also { opened += it } }

    private suspend fun lines(store: ChatStore, peer: String) = (store as RoomStore).lines(peer, 1_000).first()
    override suspend fun stored(store: ChatStore, peer: String) = lines(store, peer).filterIsInstance<Line.Stored>().map { Message(it.id, peer, it.mine, it.body, it.at) }
    override suspend fun unsent(store: ChatStore, peer: String) = lines(store, peer).filterIsInstance<Line.Waiting>().map { Unsent(it.clientId, peer, it.body, it.at, it.failed) }

    private fun theirs(id: Long, peer: String = "ben") = Message(id, peer, false, "m$id", id * 10)
    private fun waiting(name: String, peer: String = "ben", at: Long = 5) = Unsent(name, peer, "text of $name", at)

    @Test fun anAckThatIsCutShortLeavesTheMessageInOnePlace() = runBlocking {
        val store = open()
        store.queue(waiting("a")); store.queue(waiting("b"))
        // The first of the two files is written, and then the app ends.
        store.messages.talks().acked("ben", "a", StoredMessage(7, 0, true, "text of a", 70))
        assertEquals("not shown twice meanwhile", listOf("text of a", "text of b"), lines(store, "ben").map { it.body })
        assertEquals("text of b", store.talks().first().single().lastBody)
        val again = open()
        assertEquals(listOf(waiting("b")), again.outbox())
        assertEquals(listOf(7L), stored(again, "ben").map { it.id })
    }

    @Test fun aChangedLayoutKeepsTheOutboxAndSyncsFromTheStart() = runBlocking {
        val store = open()
        store.arrived(listOf(theirs(3)), 3); store.queue(waiting("a"))
        store.close()
        SQLiteDatabase.openDatabase(context.getDatabasePath("messages-ada.db").path, null, SQLiteDatabase.OPEN_READWRITE).use { it.version = 99 }
        val again = open()
        assertEquals(0, again.syncedTo())
        assertEquals(emptyList<Message>(), stored(again, "ben"))
        assertEquals(listOf(waiting("a")), again.outbox())
    }

    @Test fun aDamagedFileOfMessagesIsMadeAnew() = runBlocking {
        val store = open()
        store.arrived(listOf(theirs(3)), 3); store.queue(waiting("a"))
        store.close()
        context.getDatabasePath("messages-ada.db").writeBytes(ByteArray(8_192) { 7 })
        val again = open()
        assertEquals(0, again.syncedTo())
        assertEquals(listOf(waiting("a")), again.outbox())
        again.arrived(listOf(theirs(3)), 3)
        assertEquals(1, stored(again, "ben").size)
    }

    @Test fun anotherPersonFindsNothing() = runBlocking {
        open().run { arrived(listOf(theirs(3)), 3); queue(waiting("a")) }
        val ben = open("ben")
        assertEquals(emptyList<Unsent>(), ben.outbox())
        assertEquals(emptyList<Talk>(), ben.talks().first())
        assertTrue("${files()}", files().all { it.name.contains("-ben.db") })
        assertEquals("and the first doesn't either", emptyList<Unsent>(), open("ada").outbox())
    }

    /** Someone whose name begins like another one is another person. */
    @Test fun namesThatBeginAlikeAreDifferentPeople() = runBlocking {
        open("ada_2").queue(waiting("a"))
        open("ada")
        assertFalse(files().any { it.name.contains("ada_2") })
    }

    @Test fun loggingOutKeepsOnlyWhatWasNotSent() = runBlocking {
        val store = open()
        store.arrived(listOf(theirs(3)), 3); store.queue(waiting("a"))
        store.forget(outboxToo = false)
        assertFalse("${files()}", files().any { it.name.startsWith("messages-") })
        val again = open()
        assertEquals(listOf(waiting("a")), again.outbox())
        assertEquals(0, again.syncedTo())
        again.forget(outboxToo = true)
        assertEquals("nothing stays", emptyList<String>(), files().map { it.name })
    }

    @Test fun onlyARefusedMessageCanBeTakenAway() = runBlocking {
        val store = open()
        store.queue(waiting("a")); store.queue(waiting("b"))
        store.refused("a", "no_such_user")
        store.remove("a"); store.remove("b")
        assertEquals(listOf(waiting("b")), unsent(store, "ben"))
    }

    @Test fun aSentMessageIsStillTheOneThatWaited() = runBlocking {
        val store = open()
        store.queue(waiting("a")); store.acked("a", 7, 70)
        assertEquals(listOf(Line.Stored(7, "text of a", 70, true, "a")), lines(store, "ben"))
        assertEquals("not after opening again", null, (lines(open(), "ben").single() as Line.Stored).clientId)
    }

    @Test fun talksAreSortedByTheirLastMessage() = runBlocking {
        val store = open()
        store.arrived(listOf(theirs(1), theirs(2), theirs(3, "cy"), Message(4, "ben", true, "mine", 40), theirs(5, "dee")), 5)
        store.raise("ben", read = 1); store.raise("eve", readByPeer = 3)
        store.queue(waiting("late", "cy", at = 900)); store.queue(waiting("new", "fay", at = 20))
        assertEquals(
            listOf(Talk("cy", "text of late", 900, true, 1), Talk("dee", "m5", 50, false, 1), Talk("ben", "mine", 40, true, 1), Talk("fay", "text of new", 20, true, 0)),
            store.talks().first(),
        )
    }

    /** It stays until someone takes it away, and until then other messages come and go. */
    @Test fun aRefusedMessageDoesNotHideWhatCameAfterIt() = runBlocking {
        val store = open()
        suspend fun last() = store.talks().first().single()
        store.arrived(listOf(theirs(1)), 1)
        store.queue(waiting("a", at = 15)); store.refused("a", "storage_full")
        assertEquals("it is the newest", Talk("ben", "text of a", 15, true, 1), last())
        store.arrived(listOf(theirs(2)), 2)
        assertEquals(Talk("ben", "m2", 20, false, 2), last())
        store.queue(waiting("b", at = 12))
        assertEquals("what is on its way always counts", Talk("ben", "text of b", 12, true, 2), last())
        store.queue(waiting("c", at = 13)); store.refused("c", "storage_full")
        assertEquals("text of b", last().lastBody)
    }

    @Test fun linesAreTheNewestInOrderWithUnsentOnesLast() = runBlocking {
        val store = open()
        store.arrived((1L..9).map { theirs(it) }, 9)
        store.queue(waiting("a"))
        assertEquals(listOf("m7", "m8", "m9", "text of a"), store.lines("ben", 3).first().map { it.body })
        assertEquals(emptyList<Line>(), store.lines("nobody", 3).first())
    }

    @Test fun screensHearOfEveryChange() = runBlocking {
        val store = open()
        suspend fun until(what: suspend () -> Unit) = withTimeout(5_000) { what() }
        store.arrived(listOf(theirs(1)), 1)
        until { store.talks().first { it.singleOrNull()?.unread == 1 } }
        val seen = java.util.Collections.synchronizedList(mutableListOf<List<Line>>())
        val screen = CoroutineScope(Dispatchers.Default).launch { store.lines("ben", 50).collect { seen += it } }
        // A message that is being acked is never there twice, and never gone.
        for (n in 1..60) {
            store.queue(waiting("n$n"))
            store.acked("n$n", 100L + n, 5)
        }
        until { store.lines("ben", 100).first { it.size == 61 } }
        store.raise("ben", readByPeer = 105)
        until { store.readByPeer("ben").first { it == 105L } }
        screen.cancelAndJoin()
        assertTrue("the screen saw ${seen.size} states", seen.size > 5)
        for (state in seen) assertEquals("$state", state.size, state.distinctBy { it.body }.size)
        for ((a, b) in seen.zipWithNext()) assertTrue("something vanished", b.size >= minOf(a.size, 50))
    }
}
