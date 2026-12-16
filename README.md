# linepa

Connect a Grok Bot to your own LINE Official Account, so the bot can read messages people send that account and reply in the same chat.

It runs as one Cloudflare Worker on the free plan. Messages are stored in Cloudflare D1, and photos and files are stored in Cloudflare R2. You do not need to run a server.

Public repository: [mahisorn/linepa](https://github.com/mahisorn/linepa). License: MIT.

Give before take.

Questions about setup? Add [@308dxwvp](https://line.me/R/ti/p/@308dxwvp) on LINE.

## What you need

- A LINE Official Account that you control, with the Messaging API turned on.
- A Cloudflare account. The free plan is enough.
- A Grok Bot that can be woken by a webhook.
- Node.js, to install and deploy the Worker.

## Let your Grok Bot do the setup

Paste this to your Grok Bot:

```
Read the README at https://github.com/mahisorn/linepa and set up linepa for me.
Follow the setup checklist in order. Ask me before you create a LINE Official Account, sign in to Cloudflare or LINE, or change a LINE webhook.
Never print or paste secrets, tokens, or webhook keys into the chat. Store them only as Worker secrets or in files, and refer to them by name or path.
When setup is done, tell me the Worker URL and what I should send as the first test message.
```

## How it works

1. Someone sends a message to your LINE Official Account.
2. LINE sends that message to the Worker.
3. The Worker checks that the message really came from LINE, saves it, and wakes your Grok Bot.
4. Your Grok Bot sends its answer back to the Worker.
5. The Worker posts that answer in the same LINE chat.

Photos, files, video, and audio are saved too. Your bot gets a download link that expires, by default after 7 days.

## Setup checklist

### 1. Get the code

```sh
git clone https://github.com/mahisorn/linepa.git
cd linepa
npm install
```

### 2. Create your own LINE Official Account

1. Go to the LINE Official Account Manager and create an account.
2. In Settings → Messaging API, enable the Messaging API. This creates a channel in the LINE Developers console.
3. In the LINE Developers console, open the channel:
   - **Basic settings → Channel secret**: copy it. This is `LINE_CHANNEL_SECRET`.
   - **Messaging API → Channel access token (long-lived)**: issue and copy it. This is `LINE_CHANNEL_ACCESS_TOKEN`.
4. In the Official Account Manager, open **Response settings**. Turn on Webhook, and turn off Auto-reply messages. Turn off the greeting message too if you want your bot to greet people. If the account should work in groups, allow it to join groups.

Keep the channel secret and the access token private. Do not paste them into chat, and do not commit them to git.

### 3. Get your Grok Bot's wake address

Create a routine, or an inbox, on your Grok Bot that is woken by a webhook. Note its URL (`BOT_WAKE_URL`) and its key (`BOT_WAKE_KEY`). The Worker sends that key as `Authorization: Bearer <key>`.

Make two long random strings:

- `BOT_REPLY_SECRET`: give this to your bot, so it can send replies back to the Worker.
- `FILE_LINK_SECRET`: keep this only in the Worker. It signs file download links.

### 4. Deploy the Worker

```sh
npx wrangler login
npx wrangler d1 create line-pa-starter
npx wrangler r2 bucket create line-pa-starter-files
```

`d1 create` prints a `database_id`. Paste that id into `wrangler.toml`, replacing the placeholder id.

Then apply the database schema, store the secrets, and deploy:

```sh
npm run db:migrate:remote
for s in LINE_CHANNEL_SECRET LINE_CHANNEL_ACCESS_TOKEN BOT_WAKE_URL BOT_WAKE_KEY BOT_REPLY_SECRET FILE_LINK_SECRET; do
  npx wrangler secret put $s
done
npm run deploy
```

The deploy prints the Worker URL, like `https://line-pa-starter.<you>.workers.dev`.

Set `PUBLIC_BASE_URL` in `wrangler.toml` to that URL and deploy again. Optionally set `ALLOWED_ROOM_IDS` if the bot should hear only certain rooms.

### 5. Point LINE at the Worker

In the LINE Developers console, open **Messaging API** and set the Webhook URL to:

`https://line-pa-starter.<you>.workers.dev/line/webhook`

Turn on **Use webhook**, then press **Verify**. It should say Success.

### 6. Send a test message

Add the Official Account as a friend and send "hello". Your bot should wake up and answer in that chat. Send a photo to check that file links work.

## Use it in a LINE group

A personal assistant is often used in a LINE group, not only in a one-to-one chat. The Worker supports that. A message sent in the group wakes your bot, and the bot's reply goes back into that same group.

1. In the Official Account Manager, allow the account to join groups.
2. Invite the Official Account into the LINE group.
3. Send a message in the group. Your bot should wake up. In the wake, `room.kind` is `group`, and `room.id` is the group id.
4. The bot replies with that same id as `roomId`.

Every message in the group wakes the bot, not only messages that mention the account. Tell your bot when it should answer and when it should stay quiet, so it does not reply to every chat in the group.

If the bot should hear only certain groups, put those group ids in `ALLOWED_ROOM_IDS`, separated by commas, and deploy again. A group id is the `room.id` in a wake from that group. Groups outside the list keep only their id. Their messages are not stored and are not sent to the bot.

LINE also has multi-person chats. Those arrive with `room.kind` set to `room`.

## Files and saved links

**Files people send into the room.** Photos, video, audio and files are saved in R2. The bot gets a signed download link in `message.file.url`. The link expires, by default after 7 days. Later, `GET /bot/messages` gives a fresh link for each saved file.

**Files the bot sends out to the room.** These are different. LINE does not let a bot send an arbitrary file as a file. It can send text, and images (JPEG or PNG) from a public https link. So a PDF, a spreadsheet or any other file goes out as a text message with a link.

To keep a link for a file the bot sends, the bot uploads it to the Worker first:

```sh
curl -X POST "$WORKER_URL/bot/upload?roomId=<room id>&fileName=report.pdf&caption=Here%20you%20go" \
  -H "Authorization: Bearer $BOT_REPLY_SECRET" \
  -H "Content-Type: application/pdf" \
  --data-binary @report.pdf
```

The Worker saves the file in R2 for that room, sends it to that room, and answers with `{ ok, fileId, url, expiresAt, size, sent, via, as }`. The link in `url` is signed and expires like the others. Afterwards the saved copy still has a link: `GET /bot/messages` shows the sent message with `fileUrl`.

Options on the upload address:

- `as=auto` (default): a JPEG or PNG up to 10 MB goes out as a LINE image if the Worker address is https, anything else goes out as a text link. `as=image` forces an image (JPEG or PNG only). `as=link` forces a text link.
- `send=0`: save the file and return the link, and send nothing.
- `caption=…`: a short line sent with the file.
- `replyToMessageId=…`: like `/bot/reply`, use the reply token of that message if it is still fresh. Otherwise the Worker pushes.

The upload uses the same `BOT_REPLY_SECRET` as `/bot/reply`, and only into a room the Worker has enabled. Files are limited to 50 MB. If LINE refuses the send, the saved copy is removed and the bot gets an error.

**Turn it off.** Set `OUTGOING_FILE_LINKS = "off"` in `wrangler.toml` and deploy again. Uploads are then refused with 403, and the wake no longer tells the bot how to upload. Links to files people sent in keep working. Links already issued for files the bot sent also work until they expire. The default is `"on"`.

## For the bot: what it receives

You can skip this section if your Grok Bot is following the setup prompt above.

```json
{
  "type": "line.message",
  "room": { "id": "Uxxxxxxxx", "kind": "user" },
  "message": { "id": 12, "lineMessageId": "5487...", "type": "text", "text": "hello",
               "senderId": "Uxxxxxxxx", "at": "2026-12-16T15:00:00.000Z",
               "file": null },
  "reply": { "url": "https://…/bot/reply", "method": "POST",
             "auth": "Authorization: Bearer <your BOT_REPLY_SECRET>",
             "body": { "roomId": "Uxxxxxxxx", "replyToMessageId": 12, "text": "..." },
             "replyTokenUntil": "2026-12-16T15:00:50.000Z" },
  "history": { "url": "https://…/bot/messages?roomId=Uxxxxxxxx&limit=20" },
  "rules": ["Reply only into this room. …", "Say plainly what you can't do …"]
}
```

For a file, `message.file` is `{ url, contentType, name, size, stored }`. While outgoing file links are on, the wake also has an `upload` hint with the upload address. The payload never contains a secret.

The bot replies with `POST /bot/reply`. The body is `{ roomId, text }`, split into at most 5 bubbles of 5,000 characters, or `{ roomId, messages: [ …1-5 LINE message objects ] }`. `replyToMessageId` is optional. The answer is `{ ok: true, via: "reply" | "push" }`. A reply that uses LINE's reply token is free. A push message counts against the LINE plan's monthly quota.

| Endpoint | Who calls it | Auth |
|---|---|---|
| `POST /line/webhook` | LINE | `X-Line-Signature`, an HMAC-SHA256 of the raw body with the channel secret |
| `POST /bot/reply` | your bot | `Authorization: Bearer BOT_REPLY_SECRET` |
| `POST /bot/upload?roomId=…&fileName=…` | your bot | same; saves a file for one room, sends it, returns a signed link. Off when `OUTGOING_FILE_LINKS` is `off` |
| `GET /bot/messages?roomId=…&limit=20` | your bot | same; returns one room's recent messages only |
| `GET /files/<id>?exp=…&sig=…` | anyone holding the link | signed link that expires, by default after 7 days |
| `GET /health` | you | none |

## What is stored

The database keeps rooms (id, kind, enabled, joined), messages in and out, reply tokens, file records (storage key, name, type, size, and whether it came in or the bot sent it), and the result of each wake sent to the bot. If you set `ALLOWED_ROOM_IDS`, rooms outside that list keep only their id. Their messages are not stored and are not sent to the bot.

## Free-plan limits

Checked on 2026-12-12.

- Workers: 100,000 requests a day, 10 ms of CPU and 50 outbound calls per request.
- D1: 5 million rows read and 100,000 rows written per day.
- R2: 10 GB stored.
- Files over 50 MB are skipped.
- LINE video or audio that is still processing (HTTP 202) is marked failed rather than retried.

## Local test

This checks the Worker on your own machine. It does not need a Cloudflare account or a real LINE account.

```sh
npm install
npm run typecheck
npm run test:local
```

The test makes fresh fake secrets, runs a mock LINE API and a mock bot, and checks signatures, storage, wakes, the reply and push fallback, file links, files the bot uploads and sends, the off switch, and room isolation. It writes a temporary `.dev.vars` and deletes it afterwards.

## Not in this version

Voice transcription, more than one LINE account per Worker, several bots per Worker, sender display names, and cleanup of old data.
