package bloodchat

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** Messages closer together than this, from one person, are drawn as one run. */
private const val RUN_MS = 5 * 60_000L

/** The server takes this many bytes of UTF-8 at most, for a message without the space around it. */
private const val MAX_BODY = 4_096

fun fits(body: String): Boolean = body.trim().encodeToByteArray().size <= MAX_BODY

sealed interface Day {
    data object Today : Day
    data object Yesterday : Day
    data class On(val date: LocalDate) : Day
}

/** What stands below a message. `Read` has its time too. */
enum class Note { Sending, Time, Read, NobodyThere, NoReplyYet, NoSpace, ServerFull, Refused }

/** A message with everything that depends on its neighbours. `day` is there when a new one begins. */
data class Shown(val line: Line, val starts: Boolean, val ends: Boolean, val day: Day?, val note: Note?)

/** How `lines` are drawn, oldest first. */
fun arrange(lines: List<Line>, readByPeer: Long, zone: ZoneId, now: Long): List<Shown> {
    fun date(at: Long) = Instant.ofEpochMilli(at).atZone(zone).toLocalDate()
    val days = lines.map { date(it.at) }
    val today = date(now)
    fun failed(line: Line) = line is Line.Waiting && line.failed != null
    // Whether the message at `i` goes on with what the one before it began.
    fun continues(i: Int): Boolean {
        if (i !in 1..lines.lastIndex) return false
        val (a, b) = lines[i - 1] to lines[i]
        return a.mine == b.mine && !failed(a) && !failed(b) && b.at - a.at < RUN_MS && days[i - 1] == days[i]
    }
    val read = lines.indexOfLast { it is Line.Stored && it.mine && it.id <= readByPeer }
    return lines.mapIndexed { i, line ->
        val ends = !continues(i + 1)
        val day = when {
            i > 0 && days[i] == days[i - 1] -> null
            days[i] == today -> Day.Today
            days[i] == today.minusDays(1) -> Day.Yesterday
            else -> Day.On(days[i])
        }
        val note = when {
            line is Line.Waiting && line.failed != null -> when (line.failed) {
                "no_such_user" -> Note.NobodyThere
                "no_reply_yet" -> Note.NoReplyYet
                "storage_full" -> Note.NoSpace
                "server_full" -> Note.ServerFull
                else -> Note.Refused
            }
            line is Line.Waiting -> if (ends) Note.Sending else null
            i == read -> Note.Read
            else -> if (ends) Note.Time else null
        }
        Shown(line, !continues(i), ends, day, note)
    }
}
