package bloodchat

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.ClassRule
import org.junit.Test

/** The chat over a real connection to the real server. */
class RealChatTest {
    companion object { @ClassRule @JvmField val real = RealServer() }

    private val life = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @After fun end() = life.cancel()

    private inner class Phone {
        val name = someName()
        val vault = MemoryVault()
        val server = Server(real.url, vault, someone())
        val account = Account(server, Keys(NativeArgon2id), vault)
        val store = MemoryStore()
        @Volatile var ended = 0
        val chat = Chat(name, store, OkHttpConnector(server), life, ended = { ended++ })
        suspend fun begin() = apply { account.signUp(name, "correct horse battery") { true }; chat.start(); until("live") { chat.state.value.live } }
        fun bodies() = store.all().map { it.body }
    }

    private suspend fun until(what: String, condition: suspend () -> Boolean) = try {
        withTimeout(40_000) { while (!condition()) delay(10) }
    } catch (e: Exception) { throw AssertionError("Waited in vain for: $what", e) }

    @Test fun `two people see each other's messages and status`() = runBlocking {
        val (ada, ben) = List(2) { Phone().begin() }
        ada.chat.send(ben.name, "hello ƙ 👋")
        until("the message") { ben.bodies() == listOf("hello ƙ 👋") }
        until("the ack") { ada.store.waiting().isEmpty() }
        assertEquals(ada.name, ben.store.all().single().peer)
        assertEquals("a stranger isn't told who is online", emptyMap<String, Boolean>(), ada.chat.state.value.online)

        ben.chat.send(ada.name, "hi")
        withTimeout(5_000) { ada.chat.state.first { it.online[ben.name] == true } }
        ben.chat.writing(ada.name)
        withTimeout(5_000) { ada.chat.state.first { ben.name in it.typing } }
        ada.chat.markRead(ben.name)
        until("the read position") { ben.store.positions()[ada.name]?.readByPeer == ben.store.all().last().id }
        until("its answer") { ada.store.positions()[ben.name]?.reported == ada.store.all().last().id }

        ada.chat.send("nobody_is_called_this", "hello?")
        until("the refusal") { ada.store.waiting().singleOrNull()?.failed == "no_such_user" }
        ben.chat.stop()
        withTimeout(10_000) { ada.chat.state.first { it.online[ben.name] == false } }
        Unit
    }

    @Test fun `a server that is killed loses and doubles nothing`() = runBlocking {
        val (ada, ben) = List(2) { Phone().begin() }
        // Ben writes first, or Ada would be a stranger to him and could send only a few.
        ben.chat.send(ada.name, "first")
        until("Ben's message") { ada.store.all().size == 1 }
        val sending = life.launch { repeat(200) { ada.chat.send(ben.name, "m$it"); delay(5) } }
        until("a third to arrive") { ben.store.all().size > 60 }
        real.kill()
        val before = ada.store.all().size
        assertTrue("killed too late to prove anything", before < 201)
        delay(300)
        real.start()
        sending.join()
        until("all of them") { ada.store.waiting().isEmpty() && ben.store.all().size >= 201 }
        val all = List(200) { "m$it" } + "first"
        assertEquals(all.sorted(), ada.bodies().sorted())
        assertEquals(all.sorted(), ben.bodies().sorted())
        assertEquals("both have the same order", ada.bodies(), ben.bodies())
        assertEquals("nobody was logged out", 0, ada.ended + ben.ended)
    }

    @Test fun `a new password elsewhere ends the session here`() = runBlocking {
        val here = Phone().begin()
        val there = MemoryVault()
        val other = Account(Server(real.url, there, someone()), Keys(NativeArgon2id), there)
        other.logIn(here.name, "correct horse battery")
        other.changePassword("correct horse battery", "a much newer password")
        until("the end") { here.ended == 1 }
        // And it isn't only the open connection: the session doesn't open another.
        assertNull(here.server.me())
        val again = Phone().let { Chat(here.name, it.store, OkHttpConnector(here.server), life, ended = { it.ended++ }) to it }
        again.first.start()
        until("the refusal") { again.second.ended == 1 }
    }
}
