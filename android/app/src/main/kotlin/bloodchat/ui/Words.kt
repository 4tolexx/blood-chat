package bloodchat.ui

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import bloodchat.BadServer
import bloodchat.NotKept
import bloodchat.R
import bloodchat.Refused
import bloodchat.isGone

/** What to say about something that went wrong. */
@StringRes
fun problem(e: Exception): Int = when (e) {
    is NotKept -> R.string.not_kept
    is BadServer -> R.string.bad_server
    is Refused -> when (e.code) {
        "wrong_login" -> R.string.wrong_login
        "username_taken" -> R.string.username_taken
        "bad_username" -> R.string.bad_username
        "short_password" -> R.string.short_password
        "common_password" -> R.string.common_password
        "bad_recovery_key" -> R.string.bad_recovery_key
        "wrong_recovery" -> R.string.wrong_recovery
        "too_many_attempts" -> R.string.too_many_attempts
        "email_required" -> R.string.email_required
        "bad_email" -> R.string.bad_email
        "too_many_emails" -> R.string.too_many_emails
        "offline" -> R.string.offline
        "not_logged_in" -> R.string.logged_out
        else -> R.string.server_error
    }
    else -> R.string.app_error
}

/** Someone's name, as we show it. */
@Composable
fun nameFor(peer: String): String = if (isGone(peer)) stringResource(R.string.deleted_account) else peer
