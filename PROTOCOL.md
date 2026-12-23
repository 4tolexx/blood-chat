# Blood chat protocol

The contract between any server and any client. Blood is the first server; `conformance/run.mjs` checks a running server against this document.

## Accounts, over HTTP

Bodies are JSON and need `Content-Type: application/json`.

| Request | Body | Success |
|---|---|---|
| `POST /register` | `{"username","password"}` | 201, `{"id","username"}`, sets the cookie |
| `POST /login` | `{"username","password"}` | 200, `{"id","username"}`, sets the cookie |
| `POST /logout` | none | 204, clears the cookie |
| `GET /me` | none | 200, `{"id","username"}` |

- The session is a cookie named `session`. It lasts 30 days.
- A username is 3 to 32 letters, digits or underscores. Case is ignored, and the server always answers in lowercase.
- A password is 8 to 256 bytes.
- Failures are `{"code","message"}`: 400 `bad_request`, 401 `wrong_login` or `not_logged_in`, 403 `bad_origin`, 409 `username_taken`, 415 `not_json`, 422 `bad_username` or `bad_password`, 429 `too_many_attempts` with `Retry-After`, 500 `server_error`, 503 `busy`.

## Chat, over a WebSocket

Connect to `GET /ws` with the session cookie. Every message is one JSON text frame with a `type`. Ignore fields you don't know.

| Direction | Message |
|---|---|
| Client to server | `send{client_id,to,body}` |
| | `sync{after_id}` |
| Server to client | `ack{client_id,id,created_at}` |
| | `message{id,from,to,body,created_at}` |
| | `sync_done{last_id,more}` |
| | `error{code,client_id?}` |

`id` is a positive integer that grows with each message on the server, so ids seen by one user have gaps. `created_at` is Unix time in milliseconds. `from` and `to` are usernames.

### Receiving

1. After connecting, send `sync` with the last id you saw, or 0. It covers messages you received and messages you sent.
2. The server sends a page of `message`s in id order, then `sync_done`. If `more` is true, send `sync` again with `last_id`.
3. After a `sync_done` where `more` is false, new messages arrive as they are stored, also in id order.

No new messages arrive before step 3, so you can always save the highest `message` id you have seen, or `last_id`, as the point to continue from. Before step 3, do not count an `ack` id for this: older messages may still be on their way.

A repeated `sync` can send messages again. Use `id` to recognise them.

### Sending

- `client_id` is your own name for the message, 1 to 64 bytes, unique among everything you ever send. A random UUID is a good choice.
- `body` is 1 to 4096 bytes of UTF-8.
- `ack` means the server has stored the message safely. It does not mean the recipient has it.
- If no `ack` comes, for example because the connection dropped, send the same message again with the same `client_id`. If it was already stored you get the first `ack` again and nobody receives it twice.
- The connection that sent a message gets the `ack` only. Your other connections get the `message`.

### Errors

An `error` never closes the connection. `client_id` is present when the error is about one `send`.

| Code | Meaning |
|---|---|
| `bad_message` | Not JSON, an unknown `type`, or a missing or wrong field |
| `bad_client_id` | `client_id` is empty or too long |
| `bad_body` | `body` is empty or too long |
| `no_such_user` | Nobody has the username in `to` |
| `try_again` | The server could not store or read just now. Send the same request again, with the same `client_id` |
| `slow_down` | A second `sync` arrived before the first was answered |

### Closing

| Code | Meaning |
|---|---|
| 1001 | The server is stopping. Reconnect and `sync` |
| 1002 | The client broke the WebSocket rules |
| 1003 | Binary frames are not used |
| 1007 | The text was not valid UTF-8 |
| 1009 | A message was over 16 KiB |
| 4001 | This session was logged out. Log in before reconnecting |

A client that reads too slowly is disconnected without a close code. It loses nothing: reconnect and `sync`.
