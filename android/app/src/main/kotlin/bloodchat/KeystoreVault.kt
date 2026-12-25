package bloodchat

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.IOException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

private const val KEYSTORE = "AndroidKeyStore"
private const val NONCE = 12

/**
 * One file, encrypted with a key that Android keeps and won't hand out, so a copy of the app's files
 * is worth nothing. If that key is lost or the file is damaged, nobody is logged in any more.
 */
class KeystoreVault(context: Context, private val name: String = "vault", private val provider: String = KEYSTORE) : Vault {
    @Serializable private data class Contents(val session: String? = null, val username: String? = null, val key: String? = null, val version: Long = 0)

    // Outside of what Android backs up, on top of the rules in the manifest.
    private val file = AtomicFile(File(context.noBackupFilesDir, name))
    private var known: Contents? = null

    @Synchronized override fun session(): String? = contents().session
    @Synchronized override fun username(): String? = contents().username
    @Synchronized override fun keepSession(token: String?) {
        val new = contents().copy(session = token)
        // A session that is over has to go, and if need be everything goes with it.
        if (token != null) write(new) else try { write(new) } catch (_: NotKept) { erase() }
    }
    @Synchronized override fun keepKey(username: String, key: KeptKey) =
        write(contents().copy(username = username, key = key.key.toHexString(), version = key.version))

    @Synchronized override fun key(username: String): KeptKey? {
        val c = contents()
        return if (c.username == username && c.key != null) KeptKey(c.key.hexToByteArray(), c.version) else null
    }

    @Synchronized override fun erase() {
        known = Contents()
        file.delete()
        // Without its file the key opens nothing.
        try { forgetKey() } catch (_: Exception) { }
    }

    private fun contents(): Contents = known ?: read().also { known = it }

    private fun read(): Contents {
        val bytes = try { file.readFully() } catch (_: IOException) { return Contents() }
        try {
            if (bytes.size > NONCE) {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key() ?: return Contents(), GCMParameterSpec(128, bytes, 0, NONCE))
                return Json.decodeFromString(cipher.doFinal(bytes, NONCE, bytes.size - NONCE).decodeToString())
            }
        } catch (_: Exception) {
            // Key stores fail in more ways than they promise, and each means the same.
        }
        return Contents()
    }

    private fun write(new: Contents) {
        try {
            val sealed = try { seal(new) } catch (_: Exception) { again(new) }
            val out = file.startWrite()
            try {
                out.write(sealed)
                file.finishWrite(out)
            } catch (e: IOException) {
                file.failWrite(out)
                throw e
            }
        } catch (e: Exception) { throw NotKept(e) }
        known = new
    }

    /** A key that Android can't use any more is replaced, once. */
    private fun again(new: Contents): ByteArray { forgetKey(); return seal(new) }

    private fun seal(new: Contents): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        // Android chooses the nonce, and refuses to use one twice.
        cipher.init(Cipher.ENCRYPT_MODE, key() ?: makeKey())
        return cipher.iv + cipher.doFinal(Json.encodeToString(new).encodeToByteArray())
    }

    private fun store() = KeyStore.getInstance(provider).apply { load(null) }
    private fun key() = store().getKey(name, null) as SecretKey?
    private fun forgetKey() = store().deleteEntry(name)
    private fun makeKey(): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, provider).run {
        init(
            KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build(),
        )
        generateKey()
    }
}
