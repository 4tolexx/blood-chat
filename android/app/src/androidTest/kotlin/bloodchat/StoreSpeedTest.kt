package bloodchat

import android.database.sqlite.SQLiteDatabase
import android.os.Bundle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlin.system.measureTimeMillis
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

private const val COUNT = 50_000
private const val PEOPLE = 200
/** As many as the server sends at once. */
private const val PAGE = 100

/** A long history: nothing the screens ask for may read all of it. Prints times, for NOTES.md. */
@RunWith(AndroidJUnit4::class)
class StoreSpeedTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun aLongHistoryStaysFast() = runBlocking {
        val store = RoomStore.open(context, "speed")
        try {
            // Half of it is one conversation, and nothing is read yet.
            val all = (1L..COUNT).map { Message(it, if (it % 2 == 0L) "p0" else "p${it % PEOPLE}", it % 3 == 0L, "message number $it, about as long as most are", it) }
            val storing = measureTimeMillis { for (page in all.chunked(PAGE)) store.arrived(page, page.last().id) }
            suspend fun median(work: suspend () -> Unit): Double { work(); return List(15) { val t = System.nanoTime(); work(); (System.nanoTime() - t) / 1e6 }.sorted()[7] }
            val talks = median { assertEquals(PEOPLE / 2 + 1, store.talks().first().size) }
            val lines = median { assertEquals(100, store.lines("p0", 100).first().size) }
            val far = median { assertEquals(5_000, store.lines("p0", 5_000).first().size) }
            store.raise("p0", read = COUNT.toLong())
            val read = median { store.talks().first() }
            val one = median { store.arrived(listOf(all.last()), COUNT.toLong()) }
            val said = "%,d messages stored in %d ms. talks: %.1f ms, or %.1f ms with the long one read. lines(100): %.1f ms, lines(5000): %.1f ms. One message: %.1f ms.".format(COUNT, storing, talks, read, lines, far, one)
            InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply { putString("stream", "\n$said\n") })

            SQLiteDatabase.openDatabase(context.getDatabasePath("messages-speed.db").path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
                for (query in listOf(TalksDao.TALKS, TalksDao.LINES, TalksDao.LATEST)) {
                    val plan = db.rawQuery("EXPLAIN QUERY PLAN " + query.replace(":peer", "'p0'").replace(":limit", "100"), null).use { row -> buildList { while (row.moveToNext()) add(row.getString(3)) } }
                    assertTrue("$plan", plan.any { "messages_conversation_id" in it } && plan.none { Regex("SCAN (TABLE )?(messages|m|u|l)\\b").containsMatchIn(it) })
                }
            }
        } finally { store.close(); RoomStore.open(context, "nobody").forget(outboxToo = true) }
    }
}
