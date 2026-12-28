# Blood chat protocol

The contract between any server and any client. Blood is the first server; `conformance/run.mjs` checks a running server against this document.

## Accounts, over HTTP

Bodies are JSON and need `Content-Type: application/json`. Bytes are written as lowercase hex.

| Request | Body | Success |
|---|---|---|
| `POST /register/start` | `{"username"}` | 204: the name is allowed and free right now |
| `POST /register` | `{"username","password":PASSWORD,"recovery":RECOVERY,"email":...}` | 201, `{"id","username"}`, sets the cookie |
| `POST /login/start` | `{"username"}`, a username or an email address | 200, `{"salt","memory_kib","passes"}` |
| `POST /login` | `{"username","secret"}`, the same one | 200, `{"id","username","key_version","sealed_key"}`, sets the cookie. `username` is always the username |
| `POST /recover/start` | `{"username","secret"}`, the secret of the recovery key | 200, `{"key_version","sealed_key"}` |
| `POST /recover` | `{"username","secret","password":PASSWORD,"recovery":RECOVERY}`, the secret of the old recovery key | 200, `{"id","username"}`, sets the cookie. Every older session ends |
| `GET /ways` | none | 200, `{"email","logins","signups"}`. `signups` says whether the server takes new accounts. If not, whatever would make one gets a 403 `signups_closed`. `logins` lists the other services that people can log in with, such as `["google"]`: see "Other services". `email` says whether this server sends email. If so, every account needs a confirmed address. If not, nobody can have one, and what needs email gets a 404 `no_email` |
| `POST /forgot` | `{"username"}`, a username or an email address | 204. A link for a new password is on its way, if that account has a confirmed address |
| `POST /device` | the same | 204. The same for a link that lets a browser try the password again |
| `POST /logout` | none | 204, clears the cookie |
| `GET /me` | none | 200, `{"id","username","must_confirm","protocol"}`. `protocol` is the version of the chat protocol below |
| `GET /email` | none, but a session | 200, `{"email","asked","password","logins"}`: the confirmed address, and one that waits to be confirmed. Each can be `""`. Then whether the account has a password, and the services it is connected to |
| `POST /person` | `{"username"}`, and a session | 200, `{"username"}`: someone has this name. Otherwise a 404 `no_such_user`. Ask before opening a conversation with someone new |
| `GET /sessions` | none, but a session | 200, `{"sessions":[{"id","browser","address","first_used","last_used","current"}]}`: see "Sessions" |
| `POST /sessions/end` | `{"id"}`, and a session | 204. That session of the same person ends. An unknown `id` changes nothing |
| `POST /sessions/end-others` | `{}`, and a session | 204. Every other session of the same person ends |
| `POST /email/again` | `{}`, and a session | 204. One more link to the address that waits, if there is one |

These also need a session, and the secret of the current password, because a session alone could be someone at an unlocked screen:

| Request | Body | Success |
|---|---|---|
| `POST /unlock` | `{"secret"}` | 200, `{"key_version","sealed_key"}` |
| `POST /password` | `{"secret","password":PASSWORD}` | 204. Every other session ends |
| `POST /recovery` | `{"secret","recovery":RECOVERY}` | 204. The old recovery key stops working |
| `POST /email` | `{"secret","email","by_email":BY_EMAIL?}` | 204. The address is sent a link to confirm it, and replaces the one there is once that is opened. An account with neither a password nor a confirmed address leaves `secret` out |
| `POST /disconnect` | `{"provider","secret"}` | 204. That service no longer logs in to this account. Every other session ends |
| `POST /delete` | `{"secret"}` | 204, clears the cookies. The account is gone: see "Deleting an account". Without a password, `{}` after a new login at a service: see "Other services". A server that sends email then deletes nothing yet: it answers 202, `{"email"}`, and sends a link to that address |

These need the token of a link from an email. "Email" says more:

| Request | Body | Success |
|---|---|---|
| `POST /email/confirm` | `{"token"}` | 200, `{"username"}` |
| `POST /reset/start` | `{"token"}` | 200, `{"username","key_version"}`. The link stays good |
| `POST /reset` | `{"token","key_version","password":PASSWORD,"recovery":RECOVERY}` | 200, `{"id","username"}`, sets the cookie. Every older session ends |
| `POST /device/open` | `{"token"}` | 200, `{"username"}`, sets the cookie `device` and no other |
| `POST /delete/confirm` | `{"token"}` | 200, `{"username"}`. That account is gone: see "Deleting an account". Clears the cookies if they are of the same account |

`PASSWORD` is `{"salt","memory_kib","passes","secret","sealed_key","by_email":BY_EMAIL?}`, `BY_EMAIL` is `{"salt","secret","sealed_key"}` and `RECOVERY` is `{"secret","sealed_key"}`. "Keys" says how a client makes them. What has a `?` may be left out or `null`.

- The session is a cookie named `session`. It ends when it isn't used for 30 days. Asking `GET /me` and opening `/ws` are uses, noted at most once an hour, and `/me` then sets the cookie again, so that it lasts as long. A server with an `https` address calls it `__Host-session`, which browsers accept only over HTTPS and from exactly this host.
- Registering, logging in and recovering also set a cookie `device`, or `__Host-device`, for a year. It opens nothing. A client that sends it back keeps five guesses of its own at this name's password, so other people's wrong guesses can't lock it out. A client may ignore it.
- Logging in, registering or recovering with the cookie of a running session ends that session, as `POST /logout` does. So a browser holds one session at a time.
- A client that reconnects with a stored cookie should ask `GET /me` first whether it is still the same person: another tab may have changed the cookie.
- A username is 3 to 32 letters, digits or underscores. Case is ignored, and the server always answers in lowercase.
- `/login/start` answers for a name or an address nobody has too, with a salt that stays the same. `/register` does say whether a name is taken.
- Failures are `{"code","message"}`: 400 `bad_request`, 401 `wrong_login`, `wrong_recovery` or `not_logged_in`, 403 `bad_origin` or `email_unconfirmed`, 404 `no_email` or `no_such_user`, 409 `username_taken`, `email_taken`, `address_in_use`, `connected_already` or `other_login`, 410 `bad_link`, `bad_visit` or `visit_failed`, 415 `not_json`, 422 `bad_username`, `email_required`, `bad_email` or `bad_keys`, 429 `too_many_attempts` or `too_many_emails` with `Retry-After` in seconds, 500 `server_error`, 503 `busy`.
- Requests are limited for each client address, and new accounts more strictly. Every request with a `secret` counts as a guess, and guesses are limited for each name as well. Those from a running session of that name, or with its `device` cookie, count apart from everyone else's. Guesses at a recovery key count for each address only. A server behind a proxy takes the address from the end of `X-Forwarded-For`, which the proxy adds. For IPv6 the first 64 bits count, and the first 48 for new accounts. Opening chat connections is limited for each person.

### Sessions

`/sessions` lists the sessions of whoever asks, the last used first. One person has 100 at most: a login beyond that ends the one unused for longest. `browser` is a few words made from the `User-Agent`, such as `Chrome on Linux`, or `""`. `address` is where it was last used from, or `""` when the server doesn't know. Times are Unix milliseconds, and `last_used` can be an hour old. `current` marks the session that asks. An `id` is good for `/sessions/end` and nothing else.

### Deleting an account

- The username, address, passwords, keys, sessions, connected services and read positions are deleted at once, and every connection is closed with 4001. A confirmed address gets a last email, and so does one that was replaced so shortly before that it hasn't heard of that yet.
- Messages stay with the people they went to. From then on their `from` or `to`, and the names in `read`, are `deleted-` and a number. No username has a hyphen. A client shows such a person as a deleted account. Nobody can write to them: `send` gets `no_such_user`. `read` works.
- Clients that are connected don't hear of it. What they have already stored keeps the name.
- Notes to oneself, and messages whose other person has left as well, are deleted a little later.
- Nobody gets the username again. `/register` answers `username_taken`. Only the name of an account that never had a confirmed address or a message is free again.
- **On a server that sends email, an account whose address isn't confirmed 7 days after it was last asked for is deleted in the same way,** unless it has a confirmed one, has chatted before or was written to. Its username is free again.

### Email

On a server that sends email, every account has an address. It is private: no other person can see it or be found by it.

- **Nobody chats before their address is confirmed.** Until then the answers to `/register`, `/login`, `/recover`, `/reset` and `/me` have `"must_confirm":true`, and `/ws` answers 403 `email_unconfirmed`. Everything about the account works: logging in and out, sending the link again, and correcting the address. Messages from others wait. A client can't be told when the link is opened, which may happen on another device, so it asks `/me` every few seconds.
- `/register` without an address gets a 422 `email_required`. On a server that sends no email, `email` is left out or `null`. An account from such a time has `must_confirm` too, with nothing in `asked`, and is asked for an address.
- An address can be changed but not removed. The old one counts until the new one is confirmed.

- It counts only once its link is opened. Until then it logs nobody in, and anyone else may confirm it first. The answers don't say whether an address is known: its owner is told by email instead. Only whoever holds a link to it can get `email_taken`.
- Links look like `https://chat.example.com/#confirm=TOKEN`, `#reset=TOKEN`, `#device=TOKEN` or `#delete=TOKEN`. What stands after the `#` never reaches a server or its log. A client should take the token out of the address at once, and ask before it uses one, because mail scanners open links.
- A link works once, for its own purpose and for 30 minutes. Any later one works beside it. A new password, a reset, a recovery and a new address take back all of an account's links. Asking to confirm another address takes back the links to the one before. Whatever is wrong with a link, the answer is `bad_link`.
- **Reset.** `key_version` says which account key the new password and recovery key hold. A client that still has the key of the version that `/reset/start` names uses that key and sends that version. Any other makes a new account key and sends a version one higher. The recovery key is always a new one.
- An address gets 3 links an hour of each kind. Beyond that, asking changes nothing, and the answer stays 204. One person can ask to confirm 5 addresses an hour, and for 2 more links with `/email/again`.

### Other services

People can log in with the services that `/ways` lists. Today that is only `google`. It is made for a browser: the server and the service send it back and forth.

| Request | Body | Success |
|---|---|---|
| `POST /login/google` | `{}` | 200, `{"url"}`, and sets the cookie `visit` for 10 minutes. Go to that address |
| the same | `{"secret"}`, and a session | The same, to connect the service to this account |
| the same | `{"delete":true}`, and the session of an account without a password | The same, to show once more who they are before `/delete` |
| `GET /login/google/back` | | 303 to `/#visit=`. The service sends the browser here |
| `POST /visit` | `{}` | How it went: see below |
| `POST /visit/register` | `{"username","recovery":RECOVERY,"password":PASSWORD?,"email":...?}` | 201, `{"id","username","must_confirm"}`, sets the cookie. For someone new |

After `/#visit=`, ask `/visit` until the answer isn't 202 any more:

- **202**, `{"stage":"waiting"}`: the server is still asking the service who this is. Ask again after a moment.
- **200 with an `id`**, as from `/me`: logged in, with the cookie set. There is no `sealed_key`, because the service can't open the account key.
- **200**, `{"stage":"new","email","confirmed"}`: nobody has this login yet. Ask for a username and send `/visit/register`. If `confirmed` is true, the service runs that mailbox, so the address counts at once and `email` has to be left out. Otherwise `email` is needed as in `/register`, and gets a link.
- **200**, `{"stage":"connected"}`: the service now logs in to the account that asked.
- **200**, `{"stage":"proved"}`: they are the owner of the account that they want to delete. Ask one last time, then send `/delete` with `{}`, within the 10 minutes of the visit. If the answer is 202, a link by email is the last step. **409 `other_login`**: that login isn't the one of this account.
- **410 `visit_failed`**: they said no there, or the service's answer couldn't be believed. **410 `bad_visit`**: it took too long, or this browser never began. Begin again.
- **403 `signups_closed`**: nobody has this login yet, and the server takes no new accounts.
- **409 `address_in_use`**: the address belongs to an account that isn't connected to the service. It is never connected by itself. Its owner logs in and connects it. **409 `connected_already`**: that login has another account, or this account another login there.

An account made this way has no password until its owner sets one with a link from `/forgot`. Until then nothing that needs a `secret` works, so a service can't be disconnected while it is the only way in. A new password doesn't disconnect a service.

### Keys

The password and the recovery key never leave the client, and the server can't check how the client used them. So every client has to follow this exactly. `web/keys.js` does.

1. **Password.** Normalise it as Unicode NFKC, in UTF-8. A new one has to pass the check below, which only the client can make. An older one keeps working. Argon2id, version 1.3, with a random salt of 16 bytes, 65,536 KiB, 3 passes and 1 lane, gives 32 bytes.
2. **Recovery key.** 160 random bits as 32 characters of `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, shown in groups of 4 with hyphens. To read one: uppercase, drop spaces and hyphens, read `O` as `0`, and `I` and `L` as `1`. These 32 characters in ASCII are used below. They are random enough to need no Argon2id.
3. **Two keys from each.** HKDF-SHA-256 with an empty salt gives 32 bytes for each `info`. KIND is `password` or `recovery`.
   - `blood-chat v1 KIND login` gives the `secret` that goes to the server. The server stores only its SHA-256.
   - `blood-chat v1 KIND unlock` gives the unlock key, which stays in the client.
4. **Account key.** 32 random bytes, made once when signing up. `sealed_key` is a random nonce of 12 bytes, the account key encrypted with AES-256-GCM under the unlock key, and the tag of 16 bytes: 60 bytes in all. The additional data is `blood-chat v1 account key|KIND|USERNAME|VERSION`, with the username in lowercase and `key_version` in decimal, which is 1 for a new account.
5. **The password once more, for the email address.** `by_email` is made from the same password and account key as in steps 1, 3 and 4, with a random salt of its own, and the same 65,536 KiB and 3 passes. The additional data has the username, not the address. With one salt for both, `/login/start` would show which username an address belongs to, so the server refuses that. Make it with every new password and whenever an address is added. A new password without it takes away logging in by address until the next one that has it.

**A new password** has at least 8 characters (Unicode code points), and is none of those that everyone tries first. Any characters will do, and there are no rules about capitals, digits or signs. `client-crypto/passwords.json` has examples with their answers. To check one:

1. Normalise it as NFKC, make it lowercase and drop white space. If it then has fewer than 4 different characters, refuse it.
2. Make three more readings: without everything before its first letter and after its last one; that again with `@` and `4` read as `a`, `3` as `e`, `1` and `!` as `i`, `0` as `o`, `$` and `5` as `s`, and `7` as `t`; and the whole read in that way.
3. Refuse it if one of the four is in `web/common-passwords.txt`, or is a reading of the username.

A client must not trust the server with any of this. It refuses:

- fewer than 65,536 KiB or 3 passes, before it sends a secret, or a hacked server could make the password cheap to guess. A client should also refuse more than 1,048,576 KiB or 16 passes, and the server does.
- a `sealed_key` that doesn't open.
- a `key_version` lower than one it has seen for this account.
- a login by username that is answered with another username.

To check an implementation:

| Input | `secret` |
|---|---|
| Password `correct horse`, salt `30313233343536373839616263646566`, 65,536 KiB, 3 passes | `cfe2fbb579d1931c7369234740221aaf4bfe3312c076d6385c7e5dfc482451d0` |
| Recovery key `0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ` | `12029c312b4042ca8dbd271522d4cb1bd3375ee68f1cc24217c4db43569dc204` |

For the password, Argon2id gives `92599c67f23f1d9dce9b6f0cfb5a9b18ce110336de00799947472465edd9e49a`.

## Chat, over a WebSocket

Connect to `GET /ws?protocol=2` with the session cookie. Every message is one JSON text frame with a `type`. Ignore fields and types you don't know. Without `protocol=2` the answer is a 426 `update_needed`. `/me` says which version the server speaks, as `"protocol":2`, so a client can tell that it needs an update before it connects.

| Direction | Message |
|---|---|
| Client to server | `sync{after}` |
| | `history{conversation,before?,after?,limit?}` |
| | `send{client_id,to,body}` or `send{client_id,conversation,body,quote?}` |
| | `edit{client_id,conversation,n,body}` |
| | `delete{client_id,conversation,n}` |
| | `hide{conversation,n}` |
| | `read{conversation,up_to}` |
| | `typing{conversation}` |
| | `create{client_id,name}`, `rename{client_id,conversation,name}` |
| | `add{client_id,conversation,user}`, `remove{…}`, `promote{…}` |
| | `answer{conversation,accept}` |
| | `ping` |
| Server to client | `conversation{id,kind,name,role,first,last,read,hides,members,invited?,invited_by?,size?,unread?,newest?}` |
| | `sync_done{last,more}` |
| | `history{conversation,first,last,events}` |
| | `event{conversation,event}` |
| | `ack{client_id,conversation,n,created_at}` |
| | `hidden{conversation,n}` |
| | `read{conversation,by,up_to}` |
| | `presence{user,online}` |
| | `typing{conversation,by}` |
| | `account{changed}` |
| | `pong` |
| | `error{code,client_id?}` |

### Conversations and events

Everything happens in a conversation. `kind` is `pair` for two people, or for one person's notes to themselves, and `group` for up to 50: see "Groups". Skip a conversation of a kind you don't know, and say that your client needs an update. Two people have one conversation, which begins with the first message. An `id` is a random number from 1 to 2^53 - 1.

What happens in a conversation is an event: `{"n","kind","by","at","body"}`. Its number `n` is 1 for the first, 2 for the second, and so on. You get every number from the time you are in the conversation. `by` is a username, or `deleted-` and a number for someone who deleted their account. `at` is Unix time in milliseconds. Count an event of a kind you don't know, but don't show it.

| `kind` | What happened |
|---|---|
| `message` | Someone wrote `body`. With `quote`, it answers another message: see "Answering" |
| `edit` | The message with the number `target` now says `body` |
| `delete` | The message `target` was deleted, by `by` |
| `created`, `renamed` | A group is now called `body` |
| `added`, `removed`, `promoted` | `by` did this to `user` |
| `joined` | `by` said yes to an invitation |
| `left` | `by` left. With `user`, that person became an admin by it, because there was no other |

`edit` and `delete` have numbers of their own, but they aren't shown as messages. They change the one they name. **Only the newest text of a message is ever given out,** so the history shows each message as it is now:

- `edited` is the number of its last edit, and `edited_at` when that was. `body` is the text since then.
- `deleted` says who deleted it: its `author`, or an `admin`. There is no `body`.
- `hidden` is true when you took it out of your view. There is no `body`.
- A message with `edited` but without `edited_at` and `body` was changed when you weren't in the group, so its text isn't yours to see.
- An `edit` in the history has no `body` when a later one took its place, when the message was deleted, or when you can't see the message. Live, it has none when you can't see the message or have hidden it.

A client that keeps events has to change them when an `edit`, a `delete` or a `hidden` arrives. For a message that it doesn't have, there is nothing to do: the history will give it as it is by then. Two edits can only arrive in the order of their numbers, but an older page of history can arrive after a newer edit, so keep the one with the higher `edited`.

### The list

After connecting, send `sync` with `after` 0. The server sends a page of `conversation`s, then `sync_done`. If `more` is true, send `sync` again with `after` set to `last`. They come in no useful order: sort them by the time of `newest`.

- `first` and `last` are the numbers of the first and the last event that you can see.
- `read` is the last number you have read, and `unread` how many messages of others came after it, without the deleted ones. 100 means 100 or more.
- `hides` is how many messages you took out of your own view. If it isn't what you counted, some were hidden while you were away: ask for the history again.
- `role` is `member` or `admin`, and for a group also `invited` or `left`.
- `newest` is the newest message that you haven't hidden. When there is none among the last 500 events, it is the last event, whatever that is.
- `members` holds everyone in the conversation, you included, as `{"user","role","read","online"?}`. Their `read` is 0, and `online` is left out, when you may not know: see "Live status".

**A `conversation` also comes by itself,** without `unread` and `newest`, when one begins or changes: just before the event that does it, which `last` doesn't count yet. It takes the place of what you knew of its name, your role and its members. So a client never works out from events who is in a group. When `role` is `none`, forget the conversation.

**From your first `sync` on, every new event reaches you** as it is stored, in the order of its number, also for conversations that the list hasn't come to yet. So nothing is missed: what isn't sent to you is counted in `last`.

### Missing events

Compare the numbers. When `last`, or the number of an event or of an `ack`, is more than one past the last you have, ask for what is between with `history`:

- `history{conversation}` gives the newest events.
- With `before` it gives those just before that number, and with `after` those just after it. Not both. `after` 0 begins with the first.
- `limit` is 1 to 100, and 50 without it.

The answer holds the events from `first` to `last`, oldest first and with none left out. If you were in a group more than once, what was between isn't there: each answer is from one of those times, and the next one steps over the gap. It can be shorter than `limit` when the messages are long, so ask again from where it ends. When there is nothing, `first` and `last` are 0.

A connection may ask for one page at a time, with `sync` or `history`. Wait for the answer before you ask for the next, or it may get a `slow_down`.

### Sending

- Say where it goes with the username `to` or with the id `conversation`, not with both. `to` begins the conversation if there is none.
- `client_id` is your own name for the message, 1 to 64 bytes, unique among everything you ever send. A random UUID is a good choice.
- `body` is 1 to 4096 bytes of UTF-8.
- `ack` means the server has stored the message safely, as event `n` of `conversation`. It does not mean the other person has it.
- If no `ack` comes, for example because the connection dropped, send the same message again with the same `client_id`. If it was already stored you get the first `ack` again and nobody receives it twice.
- To someone who has never written to you, you may send 5 messages. After that a `send` gets `no_reply_yet`, until they write to you. Then there is no such limit any more. Reading is not an answer. Notes to yourself aren't limited.
- The connection that sent a message gets the `ack` only. Your other connections get the `event`.

### Answering, editing and deleting

**Answering.** `quote{n,from,to}` on a `send` names the message it answers. `from` and `to` pick a part of its text, from the character `from` to before the character `to`, both counted in Unicode code points from 0. Both are 0 for the whole message. The server checks that you can see the message, but not that it has so many characters: when a part doesn't fit, show the whole. It needs `conversation`, because `to` may begin one that has no messages yet.

**Editing.** `edit` gives a message of your own another `body`. The server forgets the text before. To someone who has never written to you, each edit counts as one of your 5 messages.

**Deleting.** `delete` takes the text of a message from everyone. It works even when your space or the server is full, and gives the space of the text back. Deleting a message that is deleted already is answered with the number of the first time.

`edit` and `delete` are answered with an `ack` that has the number of the new event, and `client_id` works as it does for `send`: use a new one each time, and the same one again after a lost connection.

**Hiding.** `hide` takes any message out of your own view, on all your devices, and nobody else hears of it. All your connections get `hidden{conversation,n}`. Hiding it again changes nothing. There is no way back.

### Groups

`create` makes a group with a name, and you as its admin. A name is 1 to 128 bytes, without spaces around it and without control characters. Two groups can have the same one.

| Request | Who may | What it does |
|---|---|---|
| `add` | Admins | Adds `user` at once if you have both written to each other, and otherwise asks them to join. Whoever left by themselves is also asked |
| `remove` | Admins, and everyone for themselves | Takes `user` out, or takes back that they were asked. With your own name you leave |
| `promote` | Admins | Makes `user` an admin too. That can't be taken back, except by removing them |
| `rename` | Admins | |
| `delete` | Admins, for messages of others | See "Answering, editing and deleting" |

Each is answered with an `ack`, and `client_id` works as it does for `send`. Everyone in the group gets a `conversation` and the event, also on the connection that asked, and then comes the `ack`. When there is no event, because someone was only asked or it was so already, `n` is 0 in the `ack`.

**Invitations.** Someone who is asked to join gets the group with `role` `invited`: its name, who asked them as `invited_by`, how many are in it as `size`, and nothing else. They answer with `answer`, which has no `ack`: a `conversation` says how it stands afterwards. Admins see in `invited` who hasn't answered. Someone who said no can't be asked again by that group. Someone who has never written to you can be asked into 5 groups by you, counting those they declined. Invitations count towards the 50 people. An invitation ends with its group: when the last person in it is gone, those still asked get a `conversation` with `role` `none`.

**Everyone sees their own time in a group.** `first` is the number of the event that brought you in. You get nothing from before it: no messages, no texts through a later edit, and no read positions. For the others, your own position begins at the event before `first`, as if you had read what you can't see. After you left or were removed, `role` is `left`, `members` is empty, and what you had stays readable. If you come back you have both your times, but not what was between.

**A group always has an admin.** When the last one leaves, whoever has been in it longest becomes one. When someone deletes their account, they leave all their groups.

### Live status

Between two people, status passes only once they have **both written to each other**. Until then, neither is told whether the other is online, is typing or has read anything. So nobody can watch a stranger by sending them one message.

**Read positions.** `read{conversation,up_to}` says that you have read everything up to the number `up_to`. The server stores the position, and it never moves back.

- The answer is `read{conversation,by,up_to}`: `by` has read everything up to `up_to`. The connection that asked always gets the position now stored.
- When the position moved, your other connections get the same message, and so does the other person. In a group everyone gets it who was there when event `up_to` happened, whether you have written to each other or not.
- If no answer comes, or the answer is `try_again`, send it again.

**Presence.** `presence{user,online}` says whether `user` is online: at least one of their connections has had an answer to `sync` and is still open. A connection that is lost without closing counts for up to a minute. Someone who reloads a page is gone for a moment only, so a client should wait about 3 seconds before it shows that a person went offline.

**Typing.** Send `typing{conversation}` when the person starts to write, and again every 3 seconds while they go on. It is never answered or stored. On `typing{conversation,by}`, show that `by` is writing for 5 seconds, or until a message from them arrives. In a group it goes to everyone.

Being in a group together doesn't show who is online.

The list says how things stand when it is sent. After that, changes arrive as they happen. A change can come before the conversation it is about: read positions never move back, and for `online` the later of the two is right. When your connection ends, you no longer know who is online.

### Changes to the account

`account{changed}` says that a way into this account was changed elsewhere, so that the owner notices when it wasn't them. `changed` is `recovery` for a new recovery key, `email` for a new address, or `login` for a service that was connected. It goes to every connection of the person except those of the session that made the change. After a new password or a disconnected service there is no such message, because every other session ends.

### Errors

An `error` never closes the connection. `client_id` is present when the error is about a request that had one.

| Code | Meaning |
|---|---|
| `bad_message` | Not JSON, an unknown `type`, or a missing or wrong field |
| `bad_client_id` | `client_id` is empty or too long |
| `bad_body` | `body` is empty or too long |
| `bad_name` | The name of the group is empty or too long, or has spaces around it or control characters |
| `no_such_user` | Nobody has the username in `to` or `user`, or they have deleted their account. For `remove` and `promote`: they aren't in the group |
| `no_reply_yet` | They have never written to you, and you have sent all the messages or invitations that a stranger may. It works once they have written |
| `already_member` | They are in the group |
| `declined` | They said no to this group, or an invitation from a stranger was taken back |
| `group_full` | The group has 50 people, counting those who are asked |
| `storage_full` | The sender's messages take up all the space one person may have. Sending again doesn't help |
| `server_full` | The server has no room for more messages. Only whoever runs it can change that |
| `no_such_conversation` | You aren't in a conversation with this id |
| `no_such_message` | `up_to` is not the number of an event that you can see. For `edit`, `delete`, `hide` and `quote`: there is no such message for you, or it is deleted |
| `not_allowed` | Someone else wrote this message, only admins may do this, or it is a conversation of two |
| `try_again` | The server could not store or read just now. Send the same request again, with the same `client_id` if it had one |
| `slow_down` | A second `sync` or `history` arrived before the first was answered |

### Limits

- **Silence.** The server sends a WebSocket ping after 30 seconds without a word, and drops the connection after 60. WebSocket libraries answer pings by themselves. Most of them don't show pings to the client, so a client that has heard nothing for a minute should send a `ping`. The answer is a `pong`.
- **Speed.** One connection may send 500 frames at once and 20 a second in the long run. Each piece of a message is a frame. The server reads anything beyond that later. Nothing is lost, but answers take longer.
- **Storage.** The messages one person has sent may take 100 MB, each counted as its text and 550 bytes more, which is the most it takes with its own deletion. An edit counts 550 bytes too, and so does what you change in a group. Hiding a message counts 50, and works without any room left. After that you get `storage_full`. Deleting, leaving and removing someone always work. A resend of a stored message still gets its `ack`.
- **Connections.** One person may have 20 at a time. More are closed with 1013. One person may also open 120 at once and then one a second. Beyond that the upgrade gets a 429.

### Closing

| Code | Meaning |
|---|---|
| 1001 | The server is stopping, or the connection has been open for a day (20 to 28 hours). Ask `/me`, reconnect and `sync` |
| 1002 | The client broke the WebSocket rules |
| 1003 | Binary frames are not used |
| 1007 | The text was not valid UTF-8 |
| 1009 | A message was over 16 KiB |
| 1013 | Too many connections, for this person or in all. Wait longer after each try |
| 4001 | This session was logged out, or the account deleted. Log in before reconnecting |

A client that reads too slowly is disconnected without a close code. It loses nothing: reconnect and `sync`.
