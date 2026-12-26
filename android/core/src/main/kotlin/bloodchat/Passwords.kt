package bloodchat

import java.text.Normalizer

/** For new passwords, as on the page. */
const val MIN_PASSWORD = 8

/** The list that the page has, too: `web/common-passwords.txt`. */
private val common: Set<String> by lazy {
    val list = checkNotNull(object {}.javaClass.getResourceAsStream("/common-passwords.txt")) { "the list of common passwords isn't in the app" }
    list.bufferedReader().useLines { lines -> lines.filter { it.isNotEmpty() }.toSet() }
}

private val AROUND = Regex("^[^\\p{L}]+|[^\\p{L}]+$")
private val LOOKALIKES = mapOf('@' to 'a', '4' to 'a', '3' to 'e', '1' to 'i', '!' to 'i', '0' to 'o', '$' to 's', '5' to 's', '7' to 't')

private fun plain(s: String) = s.map { LOOKALIKES[it] ?: it }.joinToString("")

/** A password and what is left of it without the digits and signs that people add, and with letters for lookalikes. */
private fun readings(text: String): List<String> {
    val whole = Normalizer.normalize(text, Normalizer.Form.NFKC).lowercase().filterNot { it.isWhitespace() }
    val core = whole.replace(AROUND, "")
    return listOf(whole, core, plain(core), plain(whole)).filter { it.isNotEmpty() }
}

fun lengthOf(password: String): Int = password.codePointCount(0, password.length)

/** Why this can't be the password of `username`: "short_password", "common_password", or null when it can.
    PROTOCOL.md has the rule, under "Keys". */
fun problemWith(password: String, username: String): String? {
    if (lengthOf(password) < MIN_PASSWORD) return "short_password"
    val all = readings(password)
    // Such as "aaaaaaaa" and "abababab".
    if (all.isEmpty() || all[0].codePoints().distinct().count() < 4) return "common_password"
    val own = readings(username)
    return if (all.any { it in common || it in own }) "common_password" else null
}

/** What the server calls whoever deleted their account. No username has a hyphen. */
fun isGone(name: String): Boolean = GONE.matches(name)

private val GONE = Regex("deleted-[0-9]+")
