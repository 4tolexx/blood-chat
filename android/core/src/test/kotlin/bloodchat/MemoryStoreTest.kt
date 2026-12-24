package bloodchat

/** So that the engine's tests stand on a store that behaves like the real one. */
class MemoryStoreTest : StoreContract() {
    private val kept = MemoryStore()
    override suspend fun open() = kept
    override suspend fun stored(store: ChatStore, peer: String) = kept.talk(peer)
    override suspend fun unsent(store: ChatStore, peer: String) = kept.waiting().filter { it.peer == peer }
}
