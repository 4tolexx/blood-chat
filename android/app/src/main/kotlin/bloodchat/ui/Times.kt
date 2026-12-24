package bloodchat.ui

import android.text.format.DateFormat
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import bloodchat.Day
import bloodchat.R
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Date
import kotlinx.coroutines.delay

/** Where and when we are, as far as the words for days depend on it. */
data class Here(val zone: ZoneId, val today: LocalDate) {
    /** Some moment of today. */
    val now: Long get() = today.atTime(12, 0).atZone(zone).toInstant().toEpochMilli()
}

private fun here() = ZoneId.systemDefault().let { Here(it, LocalDate.now(it)) }

/** Changes at midnight and when the person travels. */
@Composable
fun rememberHere(): Here {
    var here by remember { mutableStateOf(here()) }
    LaunchedEffect(Unit) { while (true) { here = here(); delay(20_000) } }
    return here
}

/** Writes times and days the way the phone is set. */
class Times(private val time: (Long) -> String, private val long: DateTimeFormatter, private val short: DateTimeFormatter, private val here: Here) {
    fun clock(at: Long): String = time(at)
    fun day(date: LocalDate): String = long.format(date)
    /** The time today, and the day before that. */
    fun brief(at: Long): String = Instant.ofEpochMilli(at).atZone(here.zone).toLocalDate().let { if (it == here.today) time(at) else short.format(it) }
}

@Composable
fun rememberTimes(here: Here): Times {
    val context = LocalContext.current
    val locale = LocalConfiguration.current.locales[0]
    return remember(here, locale, context) {
        fun pattern(what: String) = DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, what), locale)
        val clock = DateFormat.getTimeFormat(context)
        Times({ clock.format(Date(it)) }, pattern("EEEEdMMMM"), pattern("dMMM"), here)
    }
}

@Composable
fun dayText(day: Day, times: Times): String = when (day) {
    Day.Today -> stringResource(R.string.today)
    Day.Yesterday -> stringResource(R.string.yesterday)
    is Day.On -> times.day(day.date)
}
