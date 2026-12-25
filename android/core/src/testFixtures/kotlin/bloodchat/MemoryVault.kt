package bloodchat

open class MemoryVault : Vault {
    private var token: String? = null
    private var kept: Pair<String, KeptKey>? = null
    override fun session() = token
    override fun keepSession(token: String?) { this.token = token }
    override fun key(username: String) = kept?.takeIf { it.first == username }?.second
    override fun keepKey(username: String, key: KeptKey) { kept = username to key }
    override fun username() = kept?.first
    override fun erase() { token = null; kept = null }
}
