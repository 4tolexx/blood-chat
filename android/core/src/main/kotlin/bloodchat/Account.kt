package bloodchat

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

/** For new passwords, as on the page. */
const val MIN_PASSWORD = 15

@Serializable private class Name(val username: String)
@Serializable private class Secret(val secret: String)
@Serializable private class NamedSecret(val username: String, val secret: String)
@Serializable private class Registration(val username: String, val password: PasswordKeys, val recovery: RecoveryKeys, val email: String?)
@Serializable private class NewEmail(val secret: String, val email: String, val by_email: EmailKeys)
@Serializable private class Recovery(val username: String, val secret: String, val password: PasswordKeys, val recovery: RecoveryKeys)
@Serializable private class NewPassword(val secret: String, val password: PasswordKeys)
@Serializable private class NewRecovery(val secret: String, val recovery: RecoveryKeys)

private val EMAIL = Regex("[^\\s@]+@[^\\s@]+\\.[^\\s@]+")

/** Names are kept in small letters, and the keys are bound to the name, so it has to be the same here. */
fun cleanName(name: String): String = name.trim().lowercase()

/**
 * Getting into an account and changing its keys: PROTOCOL.md, "Accounts". The password and the keys
 * never go to the server, only what `Keys` makes of them.
 *
 * `showKey` gets a new recovery key and answers whether the person has saved it. If not, nothing happens.
 */
class Account(private val server: Server, private val keys: Keys, private val vault: Vault) {
    /** Null when the person didn't save the recovery key. `email` is sent a link to confirm it. A server that sends
        no email takes none, and any other needs one. */
    suspend fun signUp(name: String, password: String, email: String? = null, showKey: suspend (String) -> Boolean): User? {
        val username = cleanName(name)
        checkLength(password)
        // The server knows better, but by then the person would have saved a recovery key for nothing.
        if (email != null) checkEmail(email)
        server.ask("register/start", json.encodeToString(Name(username)))
        val recoveryKey = keys.newRecoveryKey()
        if (!showKey(recoveryKey)) return null
        val key = keys.newAccountKey()
        val form = slowly { Registration(username, keys.passwordFor(password, key, username, 1), keys.recoveryFor(recoveryKey, key, username, 1), email?.trim()) }
        return enter(username, KeptKey(key, 1)) { read(User.serializer(), server.ask("register", json.encodeToString(form))) }
    }

    /** `name` is a username or a confirmed email address. */
    suspend fun logIn(name: String, password: String): User {
        val typed = cleanName(name)
        val opener = opener(typed, password)
        return wholly {
            val answer = server.ask("login", json.encodeToString(NamedSecret(typed, opener.secret)))
            try {
                val sealed = read(SealedKey.serializer(), answer)
                // Only behind an address may there be another name than the one that was typed.
                val user = read(User.serializer(), answer).let { if ('@' in typed) it else ours(it, typed) }
                val username = user.username
                vault.keepKey(username, KeptKey(open(sealed, opener, username), sealed.key_version))
                user
            } catch (e: BadServer) { leave(); throw e } catch (e: NotKept) { leave(); throw e }
        }
    }

    /** A new password and a new recovery key, for someone who has the old recovery key. Null when they didn't save the new one. */
    suspend fun recover(name: String, recoveryKey: String, password: String, showKey: suspend (String) -> Boolean): User? {
        val username = cleanName(name)
        if (!keys.isRecoveryKey(recoveryKey)) throw Refused("bad_recovery_key")
        checkLength(password)
        val opener = keys.fromRecoveryKey(recoveryKey)
        val sealed = read(SealedKey.serializer(), server.ask("recover/start", json.encodeToString(NamedSecret(username, opener.secret))))
        val key = open(sealed, opener, username)
        val fresh = keys.newRecoveryKey()
        if (!showKey(fresh)) return null
        val version = sealed.key_version
        val form = slowly { Recovery(username, opener.secret, keys.passwordFor(password, key, username, version), keys.recoveryFor(fresh, key, username, version)) }
        return enter(username, KeptKey(key, version)) { read(User.serializer(), server.ask("recover", json.encodeToString(form))) }
    }

    suspend fun changePassword(old: String, new: String) {
        checkLength(new)
        val (username, secret, kept) = unlock(old)
        val form = slowly { NewPassword(secret, keys.passwordFor(new, kept.key, username, kept.version)) }
        wholly { server.ask("password", json.encodeToString(form)) }
    }

    /** Answers false when the person didn't save the new key, and the old one still counts. */
    suspend fun changeRecovery(password: String, showKey: suspend (String) -> Boolean): Boolean {
        val (username, secret, kept) = unlock(password)
        val fresh = keys.newRecoveryKey()
        if (!showKey(fresh)) return false
        val form = NewRecovery(secret, keys.recoveryFor(fresh, kept.key, username, kept.version))
        wholly { server.ask("recovery", json.encodeToString(form)) }
        return true
    }

    /** Asks to make `email` the address of the account. It is sent a link, and counts once that is opened. */
    suspend fun changeEmail(password: String, email: String) {
        checkEmail(email)
        val (username, secret, kept) = unlock(password)
        val form = slowly { NewEmail(secret, email.trim(), keys.emailKeysFor(password, kept.key, username, kept.version)) }
        server.ask("email", json.encodeToString(form))
    }

    /** Sends one more link to the address that waits to be confirmed. */
    suspend fun confirmAgain() { server.ask("email/again", "{}") }

    /** Ends the session, and then forgets it here. Fails, with nothing changed, when the server can't be reached. */
    suspend fun logOut() = wholly {
        server.logOut()
        vault.erase()
    }

    /** The account key of whoever is logged in, for which they give their password once more. */
    private suspend fun unlock(password: String): Triple<String, String, KeptKey> {
        val username = vault.username() ?: throw Refused("not_logged_in")
        val opener = opener(username, password)
        val sealed = read(SealedKey.serializer(), server.ask("unlock", json.encodeToString(Secret(opener.secret))))
        return Triple(username, opener.secret, KeptKey(open(sealed, opener, username), sealed.key_version))
    }

    private suspend fun opener(username: String, password: String): Opener {
        val settings = read(PasswordSettings.serializer(), server.ask("login/start", json.encodeToString(Name(username))))
        return slowly { keys.fromPassword(password, settings) }
    }

    /** Opens the account key the server sent, unless this phone has seen a newer one. */
    private fun open(sealed: SealedKey, opener: Opener, username: String): ByteArray {
        val key = keys.unseal(sealed, opener, username)
        val known = vault.key(username)
        if (known != null && known.version > sealed.key_version) throw BadServer("an older key")
        return key
    }

    private suspend fun enter(username: String, key: KeptKey, work: suspend () -> User): User = wholly {
        try { ours(work(), username).also { vault.keepKey(username, key) } } catch (e: BadServer) { leave(); throw e } catch (e: NotKept) { leave(); throw e }
    }

    private fun ours(user: User, username: String): User = if (user.username == username) user else throw BadServer("someone else's account")

    /** Leaves a session that we don't trust or can't keep, whether or not the server hears of it. */
    private suspend fun leave() {
        try { server.logOut() } catch (_: Refused) { }
        vault.keepSession(null)
    }

    /** Only this side ever sees the password, so nobody else can check it. */
    private fun checkLength(password: String) { if (password.codePointCount(0, password.length) < MIN_PASSWORD) throw Refused("short_password") }

    private fun checkEmail(email: String) { if (!EMAIL.matches(email.trim())) throw Refused(if (email.isBlank()) "email_required" else "bad_email") }

    /** Argon2id takes a moment and much memory. */
    private suspend fun <T> slowly(work: () -> T): T = withContext(Dispatchers.Default) { work() }

    /** What the server does and what we keep belong together, even if whoever asked has gone in between. */
    private suspend fun <T> wholly(work: suspend () -> T): T = withContext(NonCancellable) { work() }
}
