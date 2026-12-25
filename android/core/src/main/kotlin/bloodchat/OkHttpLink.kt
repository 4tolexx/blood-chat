package bloodchat

import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

private const val NORMAL = 1000

/** Real connections, with the session of `server`. */
class OkHttpConnector(private val server: Server) : Connector {
    override fun open(events: (LinkEvent) -> Unit): Link {
        val request = Request.Builder().url(server.base.newBuilder().addPathSegment("ws").build()).build()
        val socket = server.client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = events(LinkEvent.Open)
            override fun onMessage(webSocket: WebSocket, text: String) = events(LinkEvent.Text(text))
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(NORMAL, null)
                events(LinkEvent.Closed(code))
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                events(when (response?.code) { 401 -> LinkEvent.NotLoggedIn; 403 -> LinkEvent.Unconfirmed; else -> LinkEvent.Closed(null) })
        })
        return object : Link {
            override fun send(text: String) { socket.send(text) }
            // If nobody answers this, OkHttp gives up on the connection after a minute.
            override fun close() { socket.close(NORMAL, null) }
        }
    }
}
