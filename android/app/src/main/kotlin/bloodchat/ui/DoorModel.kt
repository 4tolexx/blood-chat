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
class DoorModel(private val app: App) : Asking() {
    var doing by mutableStateOf(Doing.LogIn)
        private set
    val name = TextFieldState()
    val password = TextFieldState()
    val recoveryKey = TextFieldState()

    fun turnTo(what: Doing) {
        if (busy) return
        doing = what
        error = null
        if (what == Doing.Recover) password.clearText()
    }

    fun enter() = ask {
        val (name, password) = name.written to password.written
        val show: suspend (String) -> Boolean = { show(cleanName(name), it) }
        val user = when (doing) {
            Doing.LogIn -> app.account.logIn(name, password)
            Doing.Register -> app.account.signUp(name, password, show)
            Doing.Recover -> app.account.recover(name, recoveryKey.written, password, show)
        }
        if (user != null) {
            this.name.clearText()
            this.password.clearText()
            recoveryKey.clearText()
            doing = Doing.LogIn
            app.look()
        }
    }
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
