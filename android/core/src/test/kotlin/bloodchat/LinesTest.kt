package bloodchat

import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Test

/** The same decisions as `drawMessages` and `note` in web/app.js. */
class LinesTest {
    private val lagos = ZoneId.of("Africa/Lagos")
    private fun at(day: Int, hour: Int, minute: Int = 0, second: Int = 0, zone: ZoneId = lagos) = ZonedDateTime.of(2026, 12, day, hour, minute, second, 0, zone).toInstant().toEpochMilli()
    private val now = at(24, 15)

    private fun theirs(id: Long, at: Long) = Line.Stored(id, "m$id", at, false)
    private fun ours(id: Long, at: Long) = Line.Stored(id, "m$id", at, true)
    private fun waiting(at: Long, failed: String? = null) = Line.Waiting("w$at", "waiting", at, failed)
    private fun arranged(vararg lines: Line, read: Long = 0, zone: ZoneId = lagos) = arrange(lines.toList(), read, zone, now)

    /** One letter each: `(` starts a run, `)` ends one, and `o` does both. */
    private fun runs(shown: List<Shown>) = shown.joinToString("") { if (it.starts && it.ends) "o" else if (it.starts) "(" else if (it.ends) ")" else "-" }

    @Test fun `messages of one person within five minutes are one run`() {
        val t = at(24, 12)
        assertEquals("(-)o()", runs(arranged(theirs(1, t), theirs(2, t + 299_999), theirs(3, t + 500_000), ours(4, t + 500_001), theirs(5, t + 500_002), theirs(6, t + 600_000))))
        assertEquals("five minutes are too long", "oo", runs(arranged(theirs(1, t), theirs(2, t + 300_000))))
    }

    @Test fun `a new day or a refused message ends a run`() {
        assertEquals("oo", runs(arranged(ours(1, at(23, 23, 59)), ours(2, at(24, 0, 1)))))
        assertEquals("ooo", runs(arranged(ours(1, at(24, 9)), waiting(at(24, 9, 1), "no_such_user"), waiting(at(24, 9, 2)))))
        assertEquals("()", runs(arranged(ours(1, at(24, 9)), waiting(at(24, 9, 1)))))
    }

    @Test fun `each day is named once`() {
        val shown = arranged(theirs(1, at(20, 9)), theirs(2, at(23, 9)), ours(3, at(23, 10)), theirs(4, at(24, 9)))
        assertEquals(listOf(Day.On(LocalDate.of(2026, 12, 20)), Day.Yesterday, null, Day.Today), shown.map { it.day })
    }

    @Test fun `another zone moves messages to its own days`() {
        val late = theirs(1, at(23, 23, 30))
        assertEquals(Day.Yesterday, arranged(late).single().day)
        assertEquals(Day.Today, arranged(late, zone = ZoneId.of("Asia/Tokyo")).single().day)
    }

    @Test fun `the first day after the clocks change is still today`() {
        val berlin = ZoneId.of("Europe/Berlin")
        fun march(day: Int, hour: Int) = ZonedDateTime.of(2026, 3, day, hour, 0, 0, 0, berlin).toInstant().toEpochMilli()
        val shown = arrange(listOf(theirs(1, march(28, 23)), theirs(2, march(29, 1))), 0, berlin, march(29, 23))
        assertEquals(listOf(Day.Yesterday, Day.Today), shown.map { it.day })
    }

    @Test fun `the end of a run says when, and the last one they read says so`() {
        val t = at(24, 12)
        val all = arrayOf<Line>(ours(1, t), ours(2, t + 1_000), ours(3, t + 2_000), ours(5, t + 3_000), theirs(6, t + 4_000))
        assertEquals(listOf(null, null, null, Note.Time, Note.Time), arranged(*all).map { it.note })
        // Position 4 is between two of ours: 3 was the last they could have read.
        assertEquals(listOf(null, null, Note.Read, Note.Time, Note.Time), arranged(*all, read = 4).map { it.note })
        assertEquals(listOf(null, null, null, Note.Read, Note.Time), arranged(*all, read = 9).map { it.note })
    }

    @Test fun `what isn't stored yet says so`() {
        val t = at(24, 12)
        assertEquals(listOf(null, Note.Sending), arranged(waiting(t), waiting(t + 1)).map { it.note })
        assertEquals(
            listOf(Note.NobodyThere, Note.NoReplyYet, Note.NoSpace, Note.ServerFull, Note.Refused),
            arranged(waiting(t, "no_such_user"), waiting(t + 1, "no_reply_yet"), waiting(t + 2, "storage_full"), waiting(t + 3, "server_full"), waiting(t + 4, "bad_body")).map { it.note },
        )
    }

    @Test fun `nothing is nothing`() = assertEquals(emptyList<Shown>(), arranged())

    @Test fun `the length that counts is that of the bytes`() {
        assertEquals(true, fits("👋".repeat(1_024)))
        assertEquals(false, fits("👋".repeat(1_024) + "a"))
        assertEquals("what is sent has no space around it", true, fits("  " + "a".repeat(4_096) + "\n"))
    }
}
