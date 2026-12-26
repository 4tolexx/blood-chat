package bloodchat

import android.net.ConnectivityManager
import android.os.ParcelFileDescriptor
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

private const val PASSWORD = "correct horse battery"

/** Writing to each other, with a second person who isn't on this phone. */
@RunWith(AndroidJUnit4::class)
class ChatScreensTest : ScreenTest() {
    private val me = someName()
    private val ben = Person()

    @After fun goodbye() { ben.leaves(); app.lingerMs = 30_000 }

    private fun session() = (app.who.value as Who.Someone).session
    private fun logIn(name: String = me) = runBlocking { app.account.logIn(name, PASSWORD); app.look() }

    /** Both have an account, and the app shows ours. */
    private fun begin() {
        ben.signUp()
        runBlocking { app.account.signUp(me, PASSWORD) { true }; app.look() }
        launch()
        see("Account")
    }

    private fun openTalk(name: String) { type("Write to", name); press("Open"); see(cleanName(name)); opened() }
    private fun opened() = await("the composer is there") { described("Message") }
    private fun say(text: String) { type("Message", text); press("Send") }
    private fun back() { screen.onNodeWithContentDescription("Back").performClick(); see("Account") }
    private fun described(text: String) = screen.onAllNodes(hasContentDescription(text)).fetchSemanticsNodes().isNotEmpty()
    private fun seePart(text: String) = await("“$text” is part of something") { screen.onAllNodes(hasText(text, substring = true)).fetchSemanticsNodes().isNotEmpty() }
    private fun draft() = field("Message").fetchSemanticsNode().config[SemanticsProperties.EditableText].text

    @Test fun twoPeopleTalk() {
        begin()
        see("No conversations yet. Enter someone’s username above to write to them.")
        type("Write to", "no"); press("Open"); see("A username is 3 to 32 letters, digits or underscores.")
        openTalk(ben.name.uppercase())
        see("Nothing here yet. Write the first message to ${ben.name}.")
        say("  Hello ƙ 👋 \n")
        see("Hello ƙ 👋")
        ben.connect()
        ben.until("ben has it") { ben.got() == listOf("Hello ƙ 👋") }
        assertFalse("a stranger isn’t said to be online or not", there("Online") || there("Offline"))

        ben.writes(me, "Hi Ada")
        see("Hi Ada"); see("Today"); see("Online")
        ben.until("we have read it") { ben.store.talk(me).last().id == runBlocking { ben.store.positions()[me]?.readByPeer } }
        ben.chat.writing(me); see("Writing…")
        runBlocking { ben.chat.markRead(me) }; seePart("· Read")

        back(); see("Hi Ada")
        ben.writes(me, "Still there?")
        see("Still there?"); await("one is unread") { described("1 unread") }
        press("Still there?"); opened()
        ben.until("we have read that too") { ben.store.talk(me).last().id == runBlocking { ben.store.positions()[me]?.readByPeer } }
        back(); assertFalse(described("1 unread"))
        ben.leaves()
    }

    @Test fun aScreenReaderSaysWhatArrivesWhileTheConversationIsOpen() {
        begin(); ben.connect(); ben.writes(me, "old news"); see("old news")
        saidAloud { said ->
            press("old news"); opened()
            say("Hello"); see("Hello")
            ben.writes(me, "Hi Ada")
            await("“Hi Ada” is said") { "${ben.name}: Hi Ada" in said }
            ben.writes(me, "How are you?")
            await("and what follows") { "${ben.name}: How are you?" in said }
            await("it is no extra stop in the conversation") { screen.onAllNodes(hasContentDescription("${ben.name}: How are you?")).fetchSemanticsNodes().none { SemanticsProperties.LiveRegion in it.config } }
            assertEquals("only what is new, and once each", listOf("${ben.name}: Hi Ada", "${ben.name}: How are you?"), said.toList())
        }
    }

    @Test fun theLimitIsCountedInBytes() {
        begin(); openTalk(ben.name)
        val long = "👋".repeat(1_024)
        type("Message", long + "a")
        see("This is too long to send as one message. Split it up.")
        press("Send")
        assertEquals(long + "a", draft())
        type("Message", long); gone("This is too long to send as one message. Split it up.")
        press("Send")
        ben.connect(); ben.until("ben has all of it") { ben.got() == listOf(long) }
    }

    @Test fun twoQuickTapsSendOnce() {
        begin(); openTalk(ben.name)
        type("Message", "once"); still("Send")
        screen.onNodeWithText("Send").performTouchInput { click(); click() }
        say("twice")
        ben.connect(); ben.until("ben has both") { ben.got().size >= 2 }
        assertEquals(listOf("once", "twice"), ben.got())
    }

    @Test fun whatIsBeingWrittenStays() {
        begin(); openTalk(ben.name)
        type("Message", "half a thou")
        activity.recreate()
        await("the draft is back") { described("Message") && draft() == "half a thou" }
        back(); openTalk("someone_else"); assertEquals("", draft())
        back(); openTalk(ben.name); assertEquals("half a thou", draft())
    }

    @Test fun withoutANetworkTheHistoryIsThereAndANewOneConnectsAtOnce() {
        begin(); openTalk(ben.name); say("before"); see("before")
        ben.connect(); ben.until("ben has it") { ben.got().size == 1 }
        Network.down = true
        see("Not connected. Trying again…"); see("before")
        say("meanwhile"); see("Sending…")
        // By now it waits for many seconds between two tries.
        ben.until("it has tried often", 40) { session().chat.state.value.failures >= 6 }
        Network.down = false
        val phone = context.getSystemService(ConnectivityManager::class.java)
        val first = phone.activeNetwork
        val another = CompletableFuture<Long>()
        val listener = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: android.net.Network) { if (network != first) another.complete(System.nanoTime()) }
        }
        phone.registerDefaultNetworkCallback(listener)
        try {
            wifi(false)
            val from = another.get(15, TimeUnit.SECONDS)
            ben.until("ben has the second") { ben.got() == listOf("before", "meanwhile") }
            val took = (System.nanoTime() - from) / 1_000_000
            println("sent $took ms after the phone had another network")
            assertTrue("it took $took ms", took < 3_000)
            gone("Not connected. Trying again…"); gone("Sending…")
        } finally { wifi(true); phone.unregisterNetworkCallback(listener) }
    }

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun wifi(on: Boolean) { shell("svc wifi ${if (on) "enable" else "disable"}") }

    private fun shell(command: String) = ParcelFileDescriptor.AutoCloseInputStream(InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(command)).use { it.readBytes() }

    @Test fun leavingTheScreenEndsTheConnectionAfterAWhile() {
        app.lingerMs = 3_000
        begin(); openTalk(ben.name); say("hello"); ben.connect(); ben.writes(me, "hi"); see("hi")
        ben.until("we are online") { ben.now.online[me] == true }
        activity.moveToState(Lifecycle.State.CREATED); Thread.sleep(1_500)
        activity.moveToState(Lifecycle.State.RESUMED); Thread.sleep(4_500)
        assertEquals("back in time", true, ben.now.online[me])
        activity.moveToState(Lifecycle.State.CREATED)
        ben.until("we are offline") { ben.now.online[me] == false }
        ben.writes(me, "you missed this")
        activity.moveToState(Lifecycle.State.RESUMED)
        see("you missed this"); ben.until("we are back") { ben.now.online[me] == true }
    }

    /** Changes our password on another phone while this one can't be reached and has something to send. */
    private fun losesTheSession() {
        begin(); openTalk(ben.name); say("sent"); ben.connect(); ben.until("ben has it") { ben.got().size == 1 }
        Network.down = true
        say("not sent"); see("Sending…")
        val elsewhere = Person(me).logIn()
        runBlocking { elsewhere.account.changePassword(PASSWORD, PASSWORD) }
        elsewhere.leaves()
        Network.down = false
        see("You were logged out before a message was sent. Log in as $me on this phone to send it.")
        assertNull(app.vault.session()); assertNull(app.vault.username())
        assertEquals(listOf("outbox-$me.db"), files())
    }

    private fun files() = InstrumentationRegistry.getInstrumentation().targetContext.databaseList().filter { it.endsWith(".db") }

    @Test fun aSessionEndedElsewhereKeepsWhatWasNotSent() {
        losesTheSession()
        logIn(); see("Account")
        ben.until("ben has both") { ben.got() == listOf("sent", "not sent") }
    }

    @Test fun nobodyElseFindsWhatWasNotSent() {
        losesTheSession()
        logIn(ben.name); see(ben.name)
        see("sent")
        assertFalse(files().any { me in it })
        assertFalse(there("not sent") || there("You: not sent"))
    }

    @Test fun loggingOutAsksBeforeLosingAMessage() {
        begin(); openTalk(ben.name)
        Network.down = true
        say("not sent"); see("Sending…")
        back(); press("Account"); press("Log out")
        see("Some messages haven’t been sent yet. Log out and lose them?")
        press("Cancel"); gone("Some messages haven’t been sent yet. Log out and lose them?")
        press("Log out")
        see("Some messages haven’t been sent yet. Log out and lose them?")
        // Without a network we can't log out, and nothing is lost.
        screen.onAllNodes(hasText("Log out"))[1].performClick()
        see("Couldn’t log out. Try again.")
        assertEquals(1, runBlocking { session().store.outbox().size })
        Network.down = false
        ben.connect(); ben.until("it arrives after all") { ben.got() == listOf("not sent") }
        press("Log out")
        see("New here?")
        assertEquals(emptyList<String>(), files())
        assertFalse("we asked for it", there("You are logged out. Log in again."))
    }

    @Test fun whoeverDeletedTheirAccountHasNoNameAndGetsNoAnswer() {
        ben.signUp()
        runBlocking { app.account.signUp(me, PASSWORD) { true } }
        ben.connect().writes(me, "Goodbye")
        ben.until("it is sent") { ben.store.talk(me).any { it.id > 0 } }
        ben.deletes()
        runBlocking { app.look() }
        launch()
        see("Deleted account"); assertFalse("the name is still there", there(ben.name))
        press("Goodbye")
        see("This account was deleted. You can read what was written, but nobody gets an answer any more.")
        assertFalse("they can be written to", described("Message"))
    }

    @Test fun aMessageToNobodyCanBeTakenAway() {
        begin(); openTalk("nobody_has_this"); say("hello?")
        see("Not sent. Nobody here is called nobody_has_this.")
        press("Remove"); gone("hello?")
        back(); see("No conversations yet. Enter someone’s username above to write to them.")
    }

    @Test fun olderMessagesComeAsYouScrollAndNewOnesDontPullYouAway() {
        begin()
        runBlocking { session().store.arrived((1L..350).map { Message(it, "cy", it % 4 == 0L, "message $it", it * 60_000) }, 0) }
        see("message 350"); press("message 350")
        see("message 350")
        val list = screen.onNode(hasScrollToIndexAction())
        await("the first is there") { list.performTouchInput { swipeDown(durationMillis = 60) }; there("message 1") }
        runBlocking { session().store.arrived(listOf(Message(351, "cy", false, "news", 999 * 60_000)), 0) }
        Thread.sleep(500)
        assertTrue("still at the first", there("message 1"))
        assertFalse(there("news"))
    }
}
