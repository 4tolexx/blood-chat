package bloodchat

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

/** What every ChatStore has to do. Names without spaces, because Android 8 has to run these too. */
abstract class StoreContract {
    /** The same store every time, as it is after closing the app and opening it again. */
    abstract suspend fun open(): ChatStore
    /** What is stored with one person, in the order of ids. */
    abstract suspend fun stored(store: ChatStore, peer: String): List<Message>
    /** The unsent messages to one person, with the refused ones. */
    abstract suspend fun unsent(store: ChatStore, peer: String): List<Unsent>

    private fun check(work: suspend (ChatStore) -> Unit) = runBlocking { work(open()) }
    private fun theirs(id: Long, peer: String = "ben") = Message(id, peer, false, "m$id", id * 10)
    private fun ours(id: Long, peer: String = "ben") = Message(id, peer, true, "m$id", id * 10)
    private fun waiting(name: String, peer: String = "ben") = Unsent(name, peer, "text of $name", 5)

    @Test fun aNewStoreIsEmpty() = check { s ->
        assertEquals(0, s.syncedTo())
        assertEquals(emptyList<Unsent>(), s.outbox())
        assertEquals(emptySet<String>(), s.positions().keys)
        assertEquals(0, s.latestFrom("ben"))
    }

    @Test fun knownIdsAreIgnoredAndThePlaceNeverGoesBack() = check { s ->
        s.arrived(listOf(theirs(4), ours(6), theirs(5, "cy")), 9)
        s.arrived(listOf(theirs(4).copy(body = "changed"), theirs(2)), 3)
        assertEquals(listOf(theirs(2), theirs(4), ours(6)), stored(s, "ben"))
        assertEquals(listOf(theirs(5, "cy")), stored(s, "cy"))
        assertEquals(9, s.syncedTo())
        s.arrived(emptyList(), 12)
        assertEquals(12, s.syncedTo())
    }

    @Test fun whatWasStoredIsThereAfterOpeningAgain() = check { s ->
        val long = "ƙ👋\n".repeat(400)
        s.arrived(listOf(theirs(1).copy(body = long)), 1)
        s.queue(waiting("a"))
        s.raise("ben", read = 1, reported = 1, readByPeer = 0)
        val again = open()
        assertEquals(long, stored(again, "ben").single().body)
        assertEquals(1, again.syncedTo())
        assertEquals(listOf(waiting("a")), again.outbox())
        assertEquals(1, again.positions().getValue("ben").read)
    }

    @Test fun theOutboxKeepsItsOrder() = check { s ->
        // The clock may have been put back between two messages, so it can't decide.
        val all = listOf(waiting("z").copy(at = 9), waiting("a", "cy").copy(at = 3), waiting("m").copy(at = 6))
        all.forEach { s.queue(it) }
        assertEquals(all, s.outbox())
        assertEquals(all, open().outbox())
    }

    @Test fun anAckTurnsAnUnsentMessageIntoAStoredOne() = check { s ->
        s.queue(waiting("a")); s.queue(waiting("b"))
        s.acked("a", 7, 70)
        assertEquals(listOf(Message(7, "ben", true, "text of a", 70)), stored(s, "ben"))
        assertEquals(listOf(waiting("b")), s.outbox())
        assertEquals("an ack is no place to sync from", 0, s.syncedTo())
    }

    @Test fun anAckOfAMessageThatIsThereOnlyEndsTheWaiting() = check { s ->
        s.queue(waiting("a"))
        s.arrived(listOf(ours(7).copy(body = "text of a")), 7)
        s.acked("a", 7, 70); s.acked("a", 7, 70)
        assertEquals(1, stored(s, "ben").size)
        assertEquals(emptyList<Unsent>(), unsent(s, "ben"))
    }

    @Test fun anAckOfAnUnknownNameChangesNothing() = check { s ->
        s.acked("nobody", 7, 70)
        assertEquals(emptyList<Message>(), stored(s, "ben"))
    }

    @Test fun aRefusedMessageStaysAndIsNotSentAgain() = check { s ->
        s.queue(waiting("a")); s.queue(waiting("b"))
        s.refused("a", "no_such_user"); s.refused("nobody", "no_such_user")
        assertEquals(listOf(waiting("b")), s.outbox())
        assertEquals(listOf(waiting("a").copy(failed = "no_such_user"), waiting("b")), unsent(open(), "ben"))
    }

    @Test fun positionsOnlyGoForward() = check { s ->
        fun Positions.all() = listOf(read, reported, readByPeer)
        s.raise("ben", read = 5)
        s.raise("ben", read = 3, reported = 4, readByPeer = 8)
        s.raise("cy", readByPeer = 2)
        s.raise("ben")
        assertEquals(listOf(5L, 4L, 8L), s.positions().getValue("ben").all())
        assertEquals(listOf(0L, 0L, 2L), s.positions().getValue("cy").all())
    }

    @Test fun theLatestIsTheirsAndNotOurs() = check { s ->
        s.arrived(listOf(theirs(3), theirs(4), ours(9), theirs(12, "cy")), 12)
        assertEquals(4, s.latestFrom("ben"))
        assertEquals(12, s.latestFrom("cy"))
        assertEquals(0, s.latestFrom("dee"))
    }
}
