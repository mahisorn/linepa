# linepa

Connect the Grok Bot you already have to your own LINE Official Account.
One Cloudflare Worker on the free plan, with D1 for messages and R2 for files. No server to run.

Public repository: [mahisorn/linepa](https://github.com/mahisorn/linepa). License: MIT.

Give before take.

If you want to talk to me, add [@308dxwvp](https://line.me/R/ti/p/@308dxwvp) on LINE.

## Prompt for your Grok Bot

Paste this to your Grok Bot:

```
Read the README at https://github.com/mahisorn/linepa and set up linepa for me.
Follow the setup checklist in order. Ask me before you create a LINE Official Account, sign in to Cloudflare or LINE, or change a LINE webhook.
Never print or paste secrets, tokens, or webhook keys into the chat. Store them only as Worker secrets or in files, and refer to them by name or path.
When setup is done, tell me the Worker URL and what I should send as the first test message.
```

## How it works

```
LINE ──POST /line/webhook──▶ Worker ── checks X-Line-Signature
                               ├─ saves room + message in D1
                               ├─ images/files/video/audio → R2 (signed download link)
                               └─ POST BOT_WAKE_URL (Bearer BOT_WAKE_KEY) ──▶ your Grok Bot
your Grok Bot ──POST /bot/reply (Bearer BOT_REPLY_SECRET)──▶ Worker
                               └─ LINE reply API if the reply token is still fresh, else push API
```

| Endpoint | Who calls it | Auth |
|---|---|---|
| `POST /line/webhook` | LINE | X-Line-Signature (HMAC-SHA256 of the raw body with the channel secret) |
| `POST /bot/reply` | your bot | `Authorization: Bearer BOT_REPLY_SECRET` |
| `GET /bot/messages?roomId=…&limit=20` | your bot | same; returns one room's recent messages only |
| `GET /files/<id>?exp=…&sig=…` | anyone holding the link | signed, expiring link (default 7 days) |
| `GET /health` | you | none |

## Setup checklist

### 1. Create your own LINE Official Account
1. Go to the LINE Official Account Manager and create an account.
2. In Settings → Messaging API, enable the Messaging API (this creates a channel in the LINE Developers console).
3. In the LINE Developers console, open the channel:
   - **Basic settings → Channel secret**: copy it (this is `LINE_CHANNEL_SECRET`).
   - **Messaging API → Channel access token (long-lived)**: issue and copy it (`LINE_CHANNEL_ACCESS_TOKEN`).
4. In the OA Manager **Response settings**: turn on Webhook, turn off Auto-reply messages (and the greeting message if you want your bot to greet). If the OA should work in groups, allow it to join groups.

### 2. Get your Grok Bot's wake address
Create a routine (or inbox) on your Grok Bot that is woken by a webhook. Note its URL (`BOT_WAKE_URL`) and key (`BOT_WAKE_KEY`; sent as `Authorization: Bearer <key>`).
Make two long random strings: `BOT_REPLY_SECRET` (give this to your bot as a secret) and `FILE_LINK_SECRET` (keep it only in the Worker).

### 3. Deploy the Worker
```sh
npm install
npx wrangler login
npx wrangler d1 create line-pa-starter          # paste the database_id into wrangler.toml
npx wrangler r2 bucket create line-pa-starter-files
npm run db:migrate:remote
for s in LINE_CHANNEL_SECRET LINE_CHANNEL_ACCESS_TOKEN BOT_WAKE_URL BOT_WAKE_KEY BOT_REPLY_SECRET FILE_LINK_SECRET; do
  npx wrangler secret put $s
done
npm run deploy                                    # prints https://line-pa-starter.<you>.workers.dev
```
Set `PUBLIC_BASE_URL` in wrangler.toml to that URL and deploy again (optional: `ALLOWED_ROOM_IDS` to limit which rooms your bot hears).

### 4. Set the webhook
In the LINE Developers console → Messaging API → Webhook URL: `https://line-pa-starter.<you>.workers.dev/line/webhook`. Turn on **Use webhook**, press **Verify** (expects "Success").

### 5. Test the first message
Add the OA as a friend and send "hello". Your bot should be woken with a payload like the one below, then answer through `/bot/reply`. Send a photo to check that file links work.

## What your bot receives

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
For a file, `message.file` is `{ url, contentType, name, size, stored }`. The payload never contains a secret.

Reply body: `{ roomId, text }` (split into ≤5 bubbles of 5,000 chars) or `{ roomId, messages: [ …1-5 LINE message objects ] }`, plus optional `replyToMessageId`. Answer: `{ ok: true, via: "reply" | "push" }`. Reply messages are free; push messages count against your LINE plan's monthly quota.

## Data kept (D1)
`rooms` (ids, kind, enabled, joined) · `messages` (in/out) · `reply_tokens` · `files` (R2 key, name, type, size) · `wakes` (bot webhook result). Rooms outside `ALLOWED_ROOM_IDS` keep only their id; their messages are never stored or sent to the bot.

## Free-plan limits to know (checked 2026-12-12)
Workers: 100,000 requests/day, 10 ms CPU and 50 outbound calls per request. D1: 5M rows read / 100k written per day. R2: 10 GB stored. Files over 50 MB are skipped. LINE video/audio that is still processing (HTTP 202) is marked failed rather than retried.

## Local test (no Cloudflare account, no real LINE)
```sh
npm install
npm run typecheck
npm run test:local
```
The test makes fresh fake secrets, runs a mock LINE API and a mock bot on :9911, runs `wrangler dev` with local D1/R2 on :8799, and checks signatures, storage, wake, reply/push fallback, file links and room isolation. It writes a temporary `.dev.vars` and deletes it afterwards.

## Not in this version
Voice transcription, more than one LINE account per Worker, several bots per Worker, sender display names, retention/cleanup jobs.
