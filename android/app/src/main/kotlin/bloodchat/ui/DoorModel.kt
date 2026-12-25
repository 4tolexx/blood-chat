package bloodchat.ui

import android.util.Log
import androidx.annotation.StringRes
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import bloodchat.App
import bloodchat.BadServer
import bloodchat.R
import bloodchat.Refused
import bloodchat.Session
import bloodchat.cleanName
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch

internal val TextFieldState.written: String get() = text.toString()

/** A new recovery key on the screen, waiting for the person to show that they have it. */
class ShownKey(val key: String, val owner: String) {
    internal val answer = CompletableDeferred<Boolean>()
    fun saved() { answer.complete(true) }
    fun giveUp() { answer.complete(false) }
}

/** One thing at a time, with what went wrong, and a recovery key to show on the way. It outlives a turned
    screen. What was typed and the key are never written to the phone's storage. */
abstract class Asking : ViewModel() {
    var busy by mutableStateOf(false)
        private set
    @get:StringRes var error by mutableStateOf<Int?>(null)
        protected set
    var shown by mutableStateOf<ShownKey?>(null)
        private set

    protected fun ask(explain: (Exception) -> Int = ::problem, work: suspend () -> Unit) {
        // Two quick taps arrive before the button can change.
        if (busy) return
        busy = true
        error = null
        viewModelScope.launch {
            try { work() } catch (e: CancellationException) { throw e } catch (e: Exception) {
                // The kind only: what it says could hold something private.
                if (e !is Refused) Log.w("BloodChat", "Failed: ${e.javaClass.simpleName}")
                error = explain(e)
            } finally {
                busy = false
            }
        }
    }

    protected suspend fun show(owner: String, key: String): Boolean {
        val now = ShownKey(key, owner)
        shown = now
        return try { now.answer.await() } finally { shown = null }
    }
}

enum class Doing { LogIn, Register, Recover }

/** Getting in. */
class DoorModel(private val app: App, mails: Boolean? = null) : Asking() {
    var doing by mutableStateOf(Doing.LogIn)
        private set
    /** Whether the server sends email, and so wants an address. Null until it has said so. */
    var mails by mutableStateOf(mails)
        private set
    val name = TextFieldState()
    val email = TextFieldState()
    val password = TextFieldState()
    val recoveryKey = TextFieldState()

    init { learn() }

    private fun learn() { viewModelScope.launch { mails = mails ?: try { app.server.sendsEmail() } catch (_: Refused) { null } catch (_: BadServer) { null } } }

    fun turnTo(what: Doing) {
        if (busy) return
        doing = what
        error = null
        learn()
        if (what == Doing.Recover) password.clearText()
    }

    fun enter() = ask {
        val (name, email, password) = Triple(name.written, email.written, password.written)
        val show: suspend (String) -> Boolean = { show(cleanName(name), it) }
        val user = when (doing) {
            Doing.LogIn -> app.account.logIn(name, password)
            Doing.Register -> {
                val wanted = mails ?: app.server.sendsEmail().also { mails = it }
                app.account.signUp(name, password, if (wanted) email else null, show)
            }
            Doing.Recover -> app.account.recover(name, recoveryKey.written, password, show)
        }
        if (user != null) {
            this.name.clearText()
            this.email.clearText()
            this.password.clearText()
            recoveryKey.clearText()
            doing = Doing.LogIn
            app.look(user.must_confirm)
        }
    }
}

/** Confirming an email address, without which nobody can chat. */
class ConfirmModel(private val app: App) : Asking() {
    /** The address that a link was sent to, "" when there is none yet, and null until we know. */
    var asked by mutableStateOf<String?>(null)
        private set
    /** Typing another address. */
    var changing by mutableStateOf(false)
        private set
    val email = TextFieldState()
    val password = TextFieldState()
    @get:StringRes var done by mutableStateOf<Int?>(null)
        private set

    /** Looks at the server, which is how we hear of a link that was opened elsewhere. Without an answer, the next look will do. */
    suspend fun look() {
        try {
            if (asked == null) asked = app.server.addresses().asked
            app.lookAgain()
        } catch (_: Refused) { } catch (_: BadServer) { }
    }

    fun turnToChange() { if (!busy) { changing = true; error = null; done = null } }

    fun again() { done = null; ask { app.account.confirmAgain(); done = R.string.sent_again } }

    fun change() {
        done = null
        ask({ if (it is Refused && it.code == "wrong_login") R.string.wrong_yours else problem(it) }) {
            app.account.changeEmail(password.written, email.written)
            asked = app.server.addresses().asked
            email.clearText(); password.clearText()
            changing = false
            done = R.string.sent
        }
    }

    fun logOut() { done = null; ask({ if (it is Refused) R.string.log_out_failed else problem(it) }) { app.leave() } }
}

enum class Changing { Nothing, Password, Recovery }

/** Changing the ways in, and leaving. */
class AccountModel(private val app: App, private val session: Session) : Asking() {
    var changing by mutableStateOf(Changing.Nothing)
        private set
    val current = TextFieldState()
    val new = TextFieldState()
    @get:StringRes var done by mutableStateOf<Int?>(null)
        private set

    fun turnTo(what: Changing) {
        if (busy) return
        changing = if (changing == what) Changing.Nothing else what
        current.clearText(); new.clearText()
        error = null; done = null
    }

    fun changePassword() = change(R.string.password_changed) { app.account.changePassword(current.written, new.written); true }

    fun changeRecovery(owner: String) = change(R.string.recovery_changed) { app.account.changeRecovery(current.written) { show(owner, it) } }

    private fun change(success: Int, work: suspend () -> Boolean) {
        done = null
        ask({ if (it is Refused && it.code == "wrong_login") R.string.wrong_current else problem(it) }) {
            if (work()) {
                current.clearText(); new.clearText()
                changing = Changing.Nothing
                done = success
            }
        }
    }

    /** Some messages aren't sent yet, and would be lost. */
    var doubting by mutableStateOf(false)
        private set

    fun logOut(sure: Boolean = false) = ask({ if (it is Refused) R.string.log_out_failed else problem(it) }) {
        doubting = !sure && session.store.outbox().isNotEmpty()
        if (!doubting) app.logOut()
    }

    fun stay() { doubting = false }
}
