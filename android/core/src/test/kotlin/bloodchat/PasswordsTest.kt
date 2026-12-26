package bloodchat

import java.io.File
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PasswordsTest {
    @Test fun `the page and the app refuse the same passwords`() {
        val cases = json.parseToJsonElement(File("../../client-crypto/passwords.json").readText()).jsonArray
        assertTrue(cases.size > 20)
        for (case in cases) {
            val (password, name, verdict) = case.jsonArray.map { it.jsonPrimitive.content }
            assertEquals(password, verdict, problemWith(password, name).orEmpty())
        }
    }

    @Test fun `no username looks like a deleted account`() {
        assertTrue(isGone("deleted-12"))
        for (name in listOf("deleted", "deleted_12", "deleted-", "deleted-1a", "not-deleted-1")) assertFalse(name, isGone(name))
    }
}
