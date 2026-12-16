/**
 * line-pa-starter: connect a LINE Official Account to your Grok Bot.
 *
 *   LINE ──POST /line/webhook──▶ Worker ──save──▶ D1 (+ R2 for files)
 *                                   └──POST BOT_WAKE_URL──▶ your Grok Bot
 *   your Grok Bot ──POST /bot/reply──▶ Worker ──reply or push──▶ LINE
 *   your Grok Bot ──POST /bot/upload─▶ Worker ──save in R2, send a link or image──▶ LINE   (optional)
 */

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  LINE_API_BASE: string;
  LINE_DATA_API_BASE: string;
  PUBLIC_BASE_URL: string;
  ALLOWED_ROOM_IDS: string;
  FILE_LINK_TTL_SECONDS: string;
  OUTGOING_FILE_LINKS?: string;
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  BOT_WAKE_URL: string;
  BOT_WAKE_KEY: string;
  BOT_REPLY_SECRET: string;
  FILE_LINK_SECRET: string;
}

type RoomKind = "user" | "group" | "room";
interface LineSource { type: RoomKind; userId?: string; groupId?: string; roomId?: string }
interface LineEvent {
  type: string;
  timestamp: number;
  source?: LineSource;
  replyToken?: string;
  webhookEventId?: string;
  deliveryContext?: { isRedelivery: boolean };
  message?: {
    id: string; type: string; text?: string; fileName?: string; fileSize?: number;
    packageId?: string; stickerId?: string; title?: string; address?: string;
    latitude?: number; longitude?: number;
    contentProvider?: { type: "line" | "external"; originalContentUrl?: string };
  };
}

// LINE says reply tokens are short-lived; stay well inside the window and push after that.
const REPLY_TOKEN_TTL_MS = 50_000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const FILE_TYPES = new Set(["image", "video", "audio", "file"]);
const enc = new TextEncoder();

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === "/health") return json({ ok: true });
      if (req.method === "POST" && url.pathname === "/line/webhook") return await lineWebhook(req, env, ctx);
      if (req.method === "POST" && url.pathname === "/bot/reply") return await botReply(req, env);
      if (req.method === "POST" && url.pathname === "/bot/upload") return await botUpload(req, env, url);
      if (req.method === "GET" && url.pathname === "/bot/messages") return await botMessages(req, env, url);
      if (req.method === "GET" && url.pathname.startsWith("/files/")) return await serveFile(env, url);
      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error("unhandled", errText(err));
      return json({ error: "internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

// ---------- LINE webhook ----------

async function lineWebhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = await req.text();
  const sig = req.headers.get("x-line-signature");
  if (!sig || !(await verifyLineSignature(env.LINE_CHANNEL_SECRET, raw, sig))) {
    return json({ error: "bad signature" }, 401);
  }
  let body: { events?: LineEvent[] };
  try { body = JSON.parse(raw); } catch { return json({ error: "bad json" }, 400); }
  const events = body.events ?? [];   // LINE's "Verify" button sends an empty list
  const now = Date.now();
  const allow = allowList(env);

  for (const ev of events) {
    const room = roomOf(ev.source);
    if (!room) continue;
    const allowed = allow === null || allow.has(room.id);
    const joined = ev.type === "leave" || ev.type === "unfollow" ? 0 : 1;
    await env.DB.prepare(
      "INSERT INTO rooms (id, kind, allowed, joined, first_seen, last_seen) VALUES (?1, ?2, ?3, ?4, ?5, ?5) " +
      "ON CONFLICT(id) DO UPDATE SET allowed = ?3, joined = ?4, last_seen = ?5",
    ).bind(room.id, room.kind, allowed ? 1 : 0, joined, now).run();

    // Rooms that are not enabled: keep only the id, never the content.
    if (!allowed || ev.type !== "message" || !ev.message) continue;
    const m = ev.message;
    const isFile = FILE_TYPES.has(m.type);
    const fileId = isFile ? crypto.randomUUID() : null;

    const ins = await env.DB.prepare(
      "INSERT OR IGNORE INTO messages (room_id, direction, line_msg_id, sender_id, type, text, file_id, created_at) " +
      "VALUES (?1, 'in', ?2, ?3, ?4, ?5, NULL, ?6)",
    ).bind(room.id, m.id, ev.source?.userId ?? null, m.type, describe(m), ev.timestamp || now).run();
    if (!ins.meta.changes) continue; // redelivery of a message we already have and already woke for
    const messageId = Number(ins.meta.last_row_id);

    if (ev.replyToken) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO reply_tokens (token, room_id, message_id, expires_at) VALUES (?1, ?2, ?3, ?4)",
      ).bind(ev.replyToken, room.id, messageId, now + REPLY_TOKEN_TTL_MS).run();
    }
    if (fileId) {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO files (id, room_id, r2_key, file_name, size, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6)",
        ).bind(fileId, room.id, r2Key(room.id, fileId), m.fileName ?? null, m.fileSize ?? null, now),
        env.DB.prepare("UPDATE messages SET file_id = ?1 WHERE id = ?2").bind(fileId, messageId),
      ]);
    }

    // Answer LINE fast; fetch the file and wake the bot after the response.
    ctx.waitUntil((async () => {
      let file: WakeFile | null = null;
      if (fileId) file = await saveLineContent(env, publicBase(env, req), room.id, fileId, m);
      await wakeBot(env, req, messageId, room, ev, file);
    })().catch((e) => console.error("after-response task failed", errText(e))));
  }
  return json({ ok: true });
}

interface WakeFile { url: string | null; contentType: string | null; name: string | null; size: number | null; stored: boolean }

async function saveLineContent(env: Env, base: string, roomId: string, fileId: string, m: NonNullable<LineEvent["message"]>): Promise<WakeFile> {
  const key = r2Key(roomId, fileId);
  const fail = async (why: string): Promise<WakeFile> => {
    console.warn("file not stored", fileId, why);
    await env.DB.prepare("UPDATE files SET status = 'failed' WHERE id = ?1").bind(fileId).run();
    return { url: null, contentType: null, name: m.fileName ?? null, size: m.fileSize ?? null, stored: false };
  };
  if (m.contentProvider?.type === "external") return fail("external content provider");
  const res = await fetch(env.LINE_DATA_API_BASE + "/v2/bot/message/" + encodeURIComponent(m.id) + "/content", {
    headers: { authorization: "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN },
  });
  if (res.status !== 200) return fail("LINE content status " + res.status); // 202 = video/audio still processing
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_FILE_BYTES) return fail("too large");
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_FILE_BYTES) return fail("too large");
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  await env.FILES.put(key, bytes, {
    httpMetadata: { contentType },
    customMetadata: { roomId, lineMessageId: m.id, ...(m.fileName ? { fileName: m.fileName } : {}) },
  });
  await env.DB.prepare("UPDATE files SET status = 'stored', content_type = ?2, size = ?3 WHERE id = ?1")
    .bind(fileId, contentType, bytes.byteLength).run();
  return { url: await fileLink(env, base, fileId), contentType, name: m.fileName ?? null, size: bytes.byteLength, stored: true };
}

async function wakeBot(env: Env, req: Request, messageId: number, room: { id: string; kind: RoomKind }, ev: LineEvent, file: WakeFile | null) {
  const base = publicBase(env, req);
  const m = ev.message!;
  const payload = {
    type: "line.message",
    room: { id: room.id, kind: room.kind },
    message: {
      id: messageId,
      lineMessageId: m.id,
      type: m.type,
      text: describe(m),
      senderId: ev.source?.userId ?? null,
      at: new Date(ev.timestamp || Date.now()).toISOString(),
      file,
    },
    reply: {
      url: base + "/bot/reply",
      method: "POST",
      auth: "Authorization: Bearer <your BOT_REPLY_SECRET>",
      body: { roomId: room.id, replyToMessageId: messageId, text: "..." },
      replyTokenUntil: ev.replyToken ? new Date(Date.now() + REPLY_TOKEN_TTL_MS).toISOString() : null,
    },
    history: { url: base + "/bot/messages?roomId=" + encodeURIComponent(room.id) + "&limit=20" },
    upload: outgoingFileLinksOn(env)
      ? {
          url: base + "/bot/upload?roomId=" + encodeURIComponent(room.id) + "&fileName=<name>",
          method: "POST",
          auth: "Authorization: Bearer <your BOT_REPLY_SECRET>",
          body: "the raw file bytes, with the file's Content-Type header (up to 50 MB)",
        }
      : null,
    rules: [
      "Reply only into this room. Never repeat content from other rooms.",
      "Say plainly what you can't do instead of guessing.",
    ],
  };
  let status: number | null = null;
  let error: string | null = null;
  try {
    const res = await fetch(env.BOT_WAKE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + env.BOT_WAKE_KEY },
      body: JSON.stringify(payload),
    });
    status = res.status;
    if (!res.ok) error = "bot webhook returned " + res.status;
  } catch (e) {
    error = errText(e);
  }
  await env.DB.prepare("INSERT INTO wakes (message_id, status, error, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(messageId, status, error, Date.now()).run();
}

// ---------- Bot → LINE ----------

interface ReplyBody { roomId?: string; text?: string; messages?: unknown[]; replyToMessageId?: number }

async function botReply(req: Request, env: Env): Promise<Response> {
  if (!(await bearerOk(req, env.BOT_REPLY_SECRET))) return json({ error: "unauthorized" }, 401);
  let body: ReplyBody;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  const roomId = body.roomId;
  if (!roomId) return json({ error: "roomId required" }, 400);
  const room = await env.DB.prepare("SELECT id, allowed, joined FROM rooms WHERE id = ?1").bind(roomId)
    .first<{ id: string; allowed: number; joined: number }>();
  if (!room || !room.allowed) return json({ error: "unknown or disabled room" }, 404);

  const messages = buildMessages(body);
  if (!messages) return json({ error: "send text or 1-5 LINE message objects" }, 400);

  const now = Date.now();
  const sent = await deliver(env, roomId, messages, body.replyToMessageId, now);
  if (!sent.ok) return json({ error: "LINE push failed", lineStatus: sent.lineStatus }, 502);
  const via = sent.via;

  const stmts = messages.map((msg) =>
    env.DB.prepare("INSERT INTO messages (room_id, direction, type, text, sent_via, created_at) VALUES (?1, 'out', ?2, ?3, ?4, ?5)")
      .bind(roomId, String((msg as { type?: string }).type ?? "unknown"), (msg as { text?: string }).text ?? null, via, now));
  await env.DB.batch(stmts);
  return json({ ok: true, via, sent: messages.length });
}

/** Send to LINE with the reply token when one is still fresh, otherwise push. */
async function deliver(env: Env, roomId: string, messages: unknown[], replyToMessageId: number | undefined, now: number):
  Promise<{ ok: true; via: "reply" | "push" } | { ok: false; lineStatus: number }> {
  const token = await claimReplyToken(env, roomId, replyToMessageId, now);
  if (token) {
    const res = await lineApi(env, "/v2/bot/message/reply", { replyToken: token, messages });
    if (res.ok) return { ok: true, via: "reply" };
    console.warn("reply token rejected, falling back to push", res.status);
  }
  const res = await lineApi(env, "/v2/bot/message/push", { to: roomId, messages });
  return res.ok ? { ok: true, via: "push" } : { ok: false, lineStatus: res.status };
}

function buildMessages(body: ReplyBody): unknown[] | null {
  if (Array.isArray(body.messages)) {
    return body.messages.length >= 1 && body.messages.length <= 5 ? body.messages : null;
  }
  const text = (body.text ?? "").trim();
  if (!text) return null;
  const chunks: unknown[] = [];
  for (let i = 0; i < text.length && chunks.length < 5; i += 5000) chunks.push({ type: "text", text: text.slice(i, i + 5000) });
  return chunks;
}

async function claimReplyToken(env: Env, roomId: string, messageId: number | undefined, now: number): Promise<string | null> {
  const row = messageId != null
    ? await env.DB.prepare("SELECT token FROM reply_tokens WHERE room_id = ?1 AND message_id = ?2 AND used = 0 AND expires_at > ?3")
        .bind(roomId, messageId, now).first<{ token: string }>()
    : await env.DB.prepare("SELECT token FROM reply_tokens WHERE room_id = ?1 AND used = 0 AND expires_at > ?2 ORDER BY expires_at DESC LIMIT 1")
        .bind(roomId, now).first<{ token: string }>();
  if (!row) return null;
  const upd = await env.DB.prepare("UPDATE reply_tokens SET used = 1 WHERE token = ?1 AND used = 0").bind(row.token).run();
  return upd.meta.changes ? row.token : null; // someone else used it first
}

function lineApi(env: Env, path: string, body: unknown): Promise<Response> {
  return fetch(env.LINE_API_BASE + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN },
    body: JSON.stringify(body),
  });
}

async function botMessages(req: Request, env: Env, url: URL): Promise<Response> {
  if (!(await bearerOk(req, env.BOT_REPLY_SECRET))) return json({ error: "unauthorized" }, 401);
  const roomId = url.searchParams.get("roomId");
  if (!roomId) return json({ error: "roomId required" }, 400);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? "20") || 20, 1), 100);
  const { results } = await env.DB.prepare(
    "SELECT m.id, m.direction, m.sender_id, m.type, m.text, m.file_id, m.sent_via, m.created_at, f.status AS file_status " +
    "FROM messages m LEFT JOIN files f ON f.id = m.file_id WHERE m.room_id = ?1 ORDER BY m.created_at DESC, m.id DESC LIMIT ?2",
  ).bind(roomId, limit).all<Record<string, unknown>>();
  const out = [];
  for (const r of results.reverse()) {
    out.push({ ...r, fileUrl: r.file_id && r.file_status === "stored" ? await fileLink(env, publicBase(env, req), String(r.file_id)) : null });
  }
  return json({ roomId, messages: out });
}

// ---------- Bot → room: files the bot sends out (optional) ----------

/** On unless OUTGOING_FILE_LINKS is set to off, 0, false or no. */
function outgoingFileLinksOn(env: Env): boolean {
  return !["off", "0", "false", "no"].includes((env.OUTGOING_FILE_LINKS ?? "on").trim().toLowerCase());
}

const LINE_IMAGE_TYPES = new Set(["image/jpeg", "image/png"]);
const LINE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * POST /bot/upload?roomId=…&fileName=…[&as=auto|image|link][&caption=…][&send=0][&replyToMessageId=…]
 * Body: the raw file bytes, with the file's Content-Type.
 * Saves the file in R2 for that room, sends it to the room, and returns a signed link.
 * LINE cannot send an arbitrary file as a file message, so a PDF or similar goes out as a text
 * message with the signed link. JPEG and PNG can go out as a LINE image (the link must be public https).
 */
async function botUpload(req: Request, env: Env, url: URL): Promise<Response> {
  if (!(await bearerOk(req, env.BOT_REPLY_SECRET))) return json({ error: "unauthorized" }, 401);
  if (!outgoingFileLinksOn(env)) return json({ error: "outgoing file links are turned off (OUTGOING_FILE_LINKS)" }, 403);
  const roomId = url.searchParams.get("roomId");
  if (!roomId) return json({ error: "roomId required" }, 400);
  const room = await env.DB.prepare("SELECT id, allowed FROM rooms WHERE id = ?1").bind(roomId).first<{ id: string; allowed: number }>();
  if (!room || !room.allowed) return json({ error: "unknown or disabled room" }, 404);

  const as = url.searchParams.get("as") ?? "auto";
  if (!["auto", "image", "link"].includes(as)) return json({ error: "as must be auto, image or link" }, 400);
  const send = !["0", "false", "no"].includes((url.searchParams.get("send") ?? "1").toLowerCase());
  const fileName = (url.searchParams.get("fileName") ?? "").replace(/[\u0000-\u001f\u007f/\\]/g, "_").slice(0, 200) || null;
  const caption = (url.searchParams.get("caption") ?? "").trim().slice(0, 1000);
  const replyTo = Number(url.searchParams.get("replyToMessageId")) || undefined;
  const contentType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() || "application/octet-stream";
  if (as === "image" && !LINE_IMAGE_TYPES.has(contentType)) return json({ error: "as=image needs a JPEG or PNG" }, 400);

  if (Number(req.headers.get("content-length") ?? "0") > MAX_FILE_BYTES) return json({ error: "file too large (50 MB limit)" }, 413);
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength === 0) return json({ error: "empty body: send the file bytes" }, 400);
  if (bytes.byteLength > MAX_FILE_BYTES) return json({ error: "file too large (50 MB limit)" }, 413);

  const now = Date.now();
  const fileId = crypto.randomUUID();
  const key = r2Key(roomId, fileId);
  await env.FILES.put(key, bytes, {
    httpMetadata: { contentType },
    customMetadata: { roomId, direction: "out", ...(fileName ? { fileName } : {}) },
  });
  await env.DB.prepare(
    "INSERT INTO files (id, room_id, r2_key, content_type, file_name, size, status, direction, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'stored', 'out', ?7)",
  ).bind(fileId, roomId, key, contentType, fileName, bytes.byteLength, now).run();

  const link = await fileLink(env, publicBase(env, req), fileId);
  const ttl = Number(env.FILE_LINK_TTL_SECONDS) || 604800;
  const base = { ok: true, fileId, url: link, expiresAt: new Date((Math.floor(now / 1000) + ttl) * 1000).toISOString(), contentType, name: fileName, size: bytes.byteLength };
  if (!send) return json({ ...base, sent: false });

  const asImage = as === "image" || (as === "auto" && LINE_IMAGE_TYPES.has(contentType) && bytes.byteLength <= LINE_IMAGE_MAX_BYTES && link.startsWith("https://"));
  const label = fileName ?? "file";
  const messages: unknown[] = asImage
    ? [{ type: "image", originalContentUrl: link, previewImageUrl: link }]
    : [{ type: "text", text: (caption ? caption + "\n" : "") + label + ": " + link }];
  if (asImage && caption) messages.push({ type: "text", text: caption });

  const sent = await deliver(env, roomId, messages, replyTo, now);
  if (!sent.ok) {
    // Nothing reached the room: do not leave a saved copy behind.
    await env.FILES.delete(key);
    await env.DB.prepare("UPDATE files SET status = 'failed' WHERE id = ?1").bind(fileId).run();
    return json({ error: "LINE push failed", lineStatus: sent.lineStatus }, 502);
  }
  // The history row keeps the file id, not the signed link. GET /bot/messages signs a fresh link each time.
  await env.DB.batch(messages.map((m, i) =>
    env.DB.prepare("INSERT INTO messages (room_id, direction, type, text, file_id, sent_via, created_at) VALUES (?1, 'out', ?2, ?3, ?4, ?5, ?6)")
      .bind(roomId, (m as { type: string }).type,
        i === 0 ? (asImage ? "[image] " + label : (caption ? caption + "\n" : "") + "[file] " + label) : (m as { text?: string }).text ?? null,
        i === 0 ? fileId : null, sent.via, now)));
  return json({ ...base, sent: true, via: sent.via, as: asImage ? "image" : "link" });
}

// ---------- Files ----------

async function serveFile(env: Env, url: URL): Promise<Response> {
  const id = url.pathname.slice("/files/".length);
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  if (!id || !exp || exp < Math.floor(Date.now() / 1000)) return json({ error: "link expired or invalid" }, 403);
  const expect = await hmacB64url(env.FILE_LINK_SECRET, id + "." + exp);
  if (!(await safeEqual(sig, expect))) return json({ error: "link expired or invalid" }, 403);
  const row = await env.DB.prepare("SELECT r2_key, file_name, content_type FROM files WHERE id = ?1 AND status = 'stored'")
    .bind(id).first<{ r2_key: string; file_name: string | null; content_type: string | null }>();
  if (!row) return json({ error: "not found" }, 404);
  const obj = await env.FILES.get(row.r2_key);
  if (!obj) return json({ error: "not found" }, 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("cache-control", "private, max-age=300");
  if (row.file_name) headers.set("content-disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(row.file_name));
  return new Response(obj.body, { headers });
}

async function fileLink(env: Env, base: string, fileId: string): Promise<string> {
  const ttl = Number(env.FILE_LINK_TTL_SECONDS) || 604800;
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = await hmacB64url(env.FILE_LINK_SECRET, fileId + "." + exp);
  return base + "/files/" + fileId + "?exp=" + exp + "&sig=" + sig;
}

const r2Key = (roomId: string, fileId: string) => "rooms/" + roomId + "/" + fileId;

// ---------- helpers ----------

export async function verifyLineSignature(channelSecret: string, rawBody: string, signatureB64: string): Promise<boolean> {
  let sig: Uint8Array;
  try { sig = Uint8Array.from(atob(signatureB64), (c) => c.charCodeAt(0)); } catch { return false; }
  const key = await crypto.subtle.importKey("raw", enc.encode(channelSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, sig, enc.encode(rawBody)); // constant-time compare
}

async function hmacB64url(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(da, db);
}

async function bearerOk(req: Request, secret: string): Promise<boolean> {
  if (!secret) return false;
  const h = req.headers.get("authorization") ?? "";
  if (!h.startsWith("Bearer ")) return false;
  return safeEqual(h.slice(7), secret);
}

function roomOf(s?: LineSource): { id: string; kind: RoomKind } | null {
  if (!s) return null;
  const id = s.type === "group" ? s.groupId : s.type === "room" ? s.roomId : s.userId;
  return id ? { id, kind: s.type } : null;
}

function allowList(env: Env): Set<string> | null {
  const ids = (env.ALLOWED_ROOM_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  return ids.length ? new Set(ids) : null;
}

function describe(m: NonNullable<LineEvent["message"]>): string | null {
  switch (m.type) {
    case "text": return m.text ?? "";
    case "sticker": return "[sticker " + m.packageId + "/" + m.stickerId + "]";
    case "location": return "[location] " + [m.title, m.address, m.latitude + "," + m.longitude].filter(Boolean).join(" | ");
    case "file": return "[file] " + (m.fileName ?? "");
    default: return "[" + m.type + "]";
  }
}

function publicBase(env: Env, req: Request): string {
  return (env.PUBLIC_BASE_URL || new URL(req.url).origin).replace(/\/$/, "");
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

function errText(e: unknown): string { return e instanceof Error ? e.message : String(e); }
