package bloodchat

import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** What the server says over the WebSocket: PROTOCOL.md, "Chat". */
internal sealed interface Heard {
    @Serializable class Ack(val client_id: String, val id: Long, val created_at: Long) : Heard
    @Serializable class Arrived(val id: Long, val from: String, val to: String, val body: String, val created_at: Long) : Heard
    @Serializable class SyncDone(val last_id: Long, val more: Boolean) : Heard
    @Serializable class Read(val by: String, val from: String, val up_to: Long) : Heard
    @Serializable class Presence(val user: String, val online: Boolean) : Heard
    @Serializable class Typing(val from: String) : Heard
    @Serializable class Error(val code: String, val client_id: String? = null) : Heard
}

/** Null for a type we don't know, which a newer server may have. */
internal fun hear(text: String): Heard? {
    val said: JsonObject
    val type: String
    try {
        said = json.parseToJsonElement(text).jsonObject
        type = said["type"]?.jsonPrimitive?.contentOrNull ?: throw IllegalArgumentException()
    } catch (_: IllegalArgumentException) { throw BadServer("a message we can't read") }
    val what: DeserializationStrategy<Heard> = when (type) {
        "ack" -> Heard.Ack.serializer()
        "message" -> Heard.Arrived.serializer()
        "sync_done" -> Heard.SyncDone.serializer()
        "read" -> Heard.Read.serializer()
        "presence" -> Heard.Presence.serializer()
        "typing" -> Heard.Typing.serializer()
        "error" -> Heard.Error.serializer()
        else -> return null
    }
    // What can't be read isn't repeated in the error, because it could be someone's message.
    return try { json.decodeFromJsonElement(what, said) } catch (_: IllegalArgumentException) { throw BadServer("a $type we can't read") }
}

private fun say(type: String, fields: JsonObjectBuilder.() -> Unit): String = buildJsonObject { put("type", type); fields() }.toString()

internal fun sendText(m: Unsent) = say("send") { put("client_id", m.clientId); put("to", m.peer); put("body", m.body) }
internal fun syncText(afterId: Long) = say("sync") { put("after_id", afterId) }
internal fun readText(from: String, upTo: Long) = say("read") { put("from", from); put("up_to", upTo) }
internal fun typingText(to: String) = say("typing") { put("to", to) }
