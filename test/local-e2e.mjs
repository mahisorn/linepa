#!/usr/bin/env node
// Local end-to-end test. No Cloudflare account, no real LINE, no real bot.
// Starts: a mock (LINE API + bot webhook) on :9911, and wrangler dev (local D1 + R2) on :8799.
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PERSIST = join(ROOT, ".wrangler-test");
const DEV_VARS = join(ROOT, ".dev.vars");
const MOCK_PORT = 9911, DEV_PORT = 8799;
const BASE = "http://127.0.0.1:" + DEV_PORT;
const rnd = () => randomBytes(24).toString("hex");

// Fake secrets made fresh for this run only.
const S = { channelSecret: rnd(), accessToken: rnd(), wakeKey: rnd(), replySecret: rnd(), fileSecret: rnd() };
const USER = "U" + "a".repeat(32), GROUP_OK = "C" + "b".repeat(32), GROUP_OFF = "C" + "c".repeat(32);
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5e2b5460000000049454e44ae426082", "hex");
const PDF = Buffer.from("%PDF-1.4\n% line-pa-starter test file\n%%EOF\n");

// ---------- mock LINE API + bot webhook ----------
const rec = { wakes: [], replies: [], pushes: [], log: [], content: [], badAuth: 0 }; // log = every send LINE accepted, in order
let wakeStatus = 200;
let pushFail = false;
const mock = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString();
    const auth = req.headers.authorization ?? "";
    const send = (code, obj, type = "application/json") => { res.writeHead(code, { "content-type": type }); res.end(typeof obj === "string" || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
    if (req.url === "/wake") {
      if (auth !== "Bearer " + S.wakeKey) { rec.badAuth++; return send(401, {}); }
      rec.wakes.push(JSON.parse(body));
      return send(wakeStatus, {});
    }
    if (auth !== "Bearer " + S.accessToken) { rec.badAuth++; return send(401, { message: "bad token" }); }
    if (req.url === "/v2/bot/message/reply") {
      const b = JSON.parse(body); rec.replies.push(b);
      if (pushFail || b.replyToken === "rt-expired") return send(pushFail ? 500 : 400, { message: "refused" });
      rec.log.push({ via: "reply", ...b });
      return send(200, {});
    }
    if (req.url === "/v2/bot/message/push") { if (pushFail) return send(500, {}); const b = JSON.parse(body); rec.pushes.push(b); rec.log.push({ via: "push", ...b }); return send(200, {}); }
    const m = req.url.match(/^\/v2\/bot\/message\/([^/]+)\/content$/);
    if (m && req.method === "GET") {
      rec.content.push(m[1]);
      if (m[1].startsWith("img")) return send(200, PNG, "image/png");
      if (m[1].startsWith("pdf")) return send(200, PDF, "application/pdf");
      return send(404, {});
    }
    send(404, {});
  });
});

// ---------- helpers ----------
const sign = (raw, secret = S.channelSecret) => createHmac("sha256", secret).update(raw).digest("base64");
async function hook(events, { sig, secret } = {}) {
  const raw = JSON.stringify({ destination: "Uxxxxxxxx", events });
  const headers = { "content-type": "application/json" };
  if (sig !== null) headers["x-line-signature"] = sig ?? sign(raw, secret);
  return fetch(BASE + "/line/webhook", { method: "POST", headers, body: raw });
}
const msgEvent = (source, message, replyToken, redelivery = false) => ({
  type: "message", mode: "active", timestamp: Date.now(), source, replyToken,
  webhookEventId: "ev" + rnd().slice(0, 8), deliveryContext: { isRedelivery: redelivery }, message,
});
const userSrc = { type: "user", userId: USER };
const groupSrc = (g) => ({ type: "group", groupId: g, userId: USER });
const reply = (body, auth = "Bearer " + S.replySecret) =>
  fetch(BASE + "/bot/reply", { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
function sql(q) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "DB", "--local", "--persist-to", PERSIST, "--json", "--command", q], { cwd: ROOT, env: wenv(), stdio: ["ignore", "pipe", "pipe"] }).toString();
  return JSON.parse(out)[0].results;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); } return fn(); }
function wenv() { const e = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_UPDATE_NOTIFIER: "1" }; for (const k of Object.keys(e)) if (k.startsWith("CLOUDFLARE_")) delete e[k]; return e; }

const results = [];
async function check(name, fn) {
  try { await fn(); results.push([name, true]); console.log("PASS  " + name); }
  catch (e) { results.push([name, false]); console.log("FAIL  " + name + "  -> " + e.message); }
}
const assert = (c, msg) => { if (!c) throw new Error(msg); };

// ---------- run ----------
let dev, devLog = "";
async function startDev() {
  dev = spawn("npx", ["wrangler", "dev", "--ip", "127.0.0.1", "--port", String(DEV_PORT), "--persist-to", PERSIST, "--show-interactive-dev-session=false"], { cwd: ROOT, env: wenv(), detached: true });
  dev.stdout.on("data", (d) => (devLog += d)); dev.stderr.on("data", (d) => (devLog += d));
  const up = await (async () => { for (let i = 0; i < 120; i++) { try { if ((await fetch(BASE + "/health")).ok) return true; } catch {} await sleep(500); } return false; })();
  if (!up) throw new Error("wrangler dev did not start:\n" + devLog.slice(-2000));
}
async function stopDev() {
  try { process.kill(-dev.pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 60; i++) { try { await fetch(BASE + "/health"); } catch { return; } await sleep(250); }
}
async function main() {
  rmSync(PERSIST, { recursive: true, force: true });
  if (existsSync(DEV_VARS)) throw new Error(".dev.vars already exists; move it away before running the test");
  writeFileSync(DEV_VARS, [
    "LINE_CHANNEL_SECRET=" + S.channelSecret,
    "LINE_CHANNEL_ACCESS_TOKEN=" + S.accessToken,
    "BOT_WAKE_URL=http://127.0.0.1:" + MOCK_PORT + "/wake",
    "BOT_WAKE_KEY=" + S.wakeKey,
    "BOT_REPLY_SECRET=" + S.replySecret,
    "FILE_LINK_SECRET=" + S.fileSecret,
    "LINE_API_BASE=http://127.0.0.1:" + MOCK_PORT,
    "LINE_DATA_API_BASE=http://127.0.0.1:" + MOCK_PORT,
    "ALLOWED_ROOM_IDS=" + USER + "," + GROUP_OK,
  ].join("\n") + "\n", { mode: 0o600 });

  await new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r));
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", PERSIST], { cwd: ROOT, env: wenv(), stdio: ["ignore", "pipe", "pipe"] });
  await startDev();

  await check("health endpoint answers", async () => assert((await fetch(BASE + "/health")).ok, "not ok"));

  await check("webhook with wrong signature is rejected (401) and nothing stored", async () => {
    const r1 = await hook([msgEvent(userSrc, { id: "m-bad", type: "text", text: "forged" }, "rt-bad")], { secret: "not-the-secret" });
    const r2 = await hook([msgEvent(userSrc, { id: "m-bad2", type: "text", text: "nosig" }, "rt-bad2")], { sig: null });
    assert(r1.status === 401 && r2.status === 401, "got " + r1.status + "/" + r2.status);
    assert(sql("SELECT count(*) AS n FROM messages")[0].n === 0, "message was stored");
    await sleep(500); assert(rec.wakes.length === 0, "bot was woken");
  });

  await check("LINE 'Verify' ping (empty events, good signature) returns 200", async () => {
    assert((await hook([])).status === 200, "not 200");
  });

  await check("good text message: 200, stored in D1, wake delivered with key and payload", async () => {
    const r = await hook([msgEvent(userSrc, { id: "m-1", type: "text", text: "hello pa" }, "rt-1")]);
    assert(r.status === 200, "status " + r.status);
    const rows = sql("SELECT room_id, direction, type, text, line_msg_id FROM messages WHERE line_msg_id='m-1'");
    assert(rows.length === 1 && rows[0].text === "hello pa" && rows[0].room_id === USER, JSON.stringify(rows));
    assert(sql("SELECT count(*) AS n FROM reply_tokens WHERE token='rt-1'")[0].n === 1, "reply token not saved");
    const w = await until(() => rec.wakes.find((x) => x.message.lineMessageId === "m-1"));
    assert(w, "no wake");
    assert(w.room.id === USER && w.message.text === "hello pa" && w.reply.url === BASE + "/bot/reply", JSON.stringify(w));
    const blob = JSON.stringify(w); assert(!Object.values(S).some((v) => blob.includes(v)), "a secret leaked into the wake payload");
    assert(sql("SELECT status FROM wakes")[0]?.status === 200, "wake status not recorded");
  });

  await check("redelivered message is not stored twice or re-woken", async () => {
    const r = await hook([msgEvent(userSrc, { id: "m-1", type: "text", text: "hello pa" }, "rt-1b", true)]);
    assert(r.status === 200, "status " + r.status);
    await sleep(800);
    assert(sql("SELECT count(*) AS n FROM messages WHERE line_msg_id='m-1'")[0].n === 1, "duplicate row");
    assert(rec.wakes.filter((x) => x.message.lineMessageId === "m-1").length === 1, "woken twice");
  });

  await check("reply without auth or with wrong secret is rejected (401), LINE not called", async () => {
    const a = await reply({ roomId: USER, text: "x" }, null);
    const b = await reply({ roomId: USER, text: "x" }, "Bearer wrong");
    const c = await reply({ roomId: USER, text: "x" }, S.replySecret); // no Bearer prefix
    assert(a.status === 401 && b.status === 401 && c.status === 401, [a.status, b.status, c.status].join("/"));
    assert(rec.replies.length === 0 && rec.pushes.length === 0, "LINE was called");
  });

  await check("bot reply within token window goes out via LINE reply API (mock)", async () => {
    const r = await reply({ roomId: USER, replyToMessageId: rec.wakes[0].message.id, text: "hi from bot" });
    const j = await r.json();
    assert(r.status === 200 && j.via === "reply", JSON.stringify(j));
    const got = rec.replies.at(-1);
    assert(got.replyToken === "rt-1" && got.messages[0].text === "hi from bot", JSON.stringify(got));
    assert(sql("SELECT count(*) AS n FROM messages WHERE direction='out' AND sent_via='reply'")[0].n === 1, "outbound not stored");
  });

  await check("second reply (token already used) falls back to push", async () => {
    const r = await reply({ roomId: USER, text: "follow-up" });
    const j = await r.json();
    assert(r.status === 200 && j.via === "push", JSON.stringify(j));
    assert(rec.pushes.at(-1).to === USER && rec.pushes.at(-1).messages[0].text === "follow-up", "push body wrong");
  });

  await check("reply token rejected by LINE falls back to push", async () => {
    await hook([msgEvent(groupSrc(GROUP_OK), { id: "m-2", type: "text", text: "group msg" }, "rt-expired")]);
    const w = await until(() => rec.wakes.find((x) => x.message.lineMessageId === "m-2"));
    const r = await reply({ roomId: GROUP_OK, replyToMessageId: w.message.id, text: "late answer" });
    const j = await r.json();
    assert(j.via === "push" && rec.replies.at(-1).replyToken === "rt-expired" && rec.pushes.at(-1).to === GROUP_OK, JSON.stringify(j));
  });

  await check("reply to unknown room is refused (404)", async () => {
    const r = await reply({ roomId: "Cunknown", text: "x" });
    assert(r.status === 404, "status " + r.status);
  });

  let imgUrl;
  await check("image message is saved to local R2 and the link serves the same bytes", async () => {
    await hook([msgEvent(userSrc, { id: "img-1", type: "image", contentProvider: { type: "line" } }, "rt-3")]);
    const w = await until(() => rec.wakes.find((x) => x.message.lineMessageId === "img-1"));
    assert(w?.message.file?.stored && w.message.file.url, "wake has no file link: " + JSON.stringify(w?.message));
    imgUrl = w.message.file.url;
    const row = sql("SELECT r2_key, status, content_type, size FROM files")[0];
    assert(row.status === "stored" && row.content_type === "image/png" && row.size === PNG.length, JSON.stringify(row));
    const f = await fetch(imgUrl);
    const bytes = Buffer.from(await f.arrayBuffer());
    assert(f.status === 200 && f.headers.get("content-type") === "image/png" && bytes.equals(PNG), "bad file response " + f.status);
  });

  await check("file link with tampered signature or expiry is refused (403)", async () => {
    const u = new URL(imgUrl);
    const bad1 = new URL(u); bad1.searchParams.set("sig", "A" + u.searchParams.get("sig").slice(1));
    const bad2 = new URL(u); bad2.searchParams.set("exp", String(Number(u.searchParams.get("exp")) + 60));
    const bad3 = new URL(u); bad3.search = "";
    const st = await Promise.all([bad1, bad2, bad3].map(async (x) => (await fetch(x)).status));
    assert(st.every((s) => s === 403), st.join("/"));
  });

  await check("file message (PDF) keeps its name and downloads as attachment", async () => {
    await hook([msgEvent(groupSrc(GROUP_OK), { id: "pdf-1", type: "file", fileName: "ใบเสนอราคา.pdf", fileSize: PDF.length }, "rt-4")]);
    const w = await until(() => rec.wakes.find((x) => x.message.lineMessageId === "pdf-1"));
    const f = await fetch(w.message.file.url);
    const bytes = Buffer.from(await f.arrayBuffer());
    assert(bytes.equals(PDF) && (f.headers.get("content-disposition") ?? "").includes(encodeURIComponent("ใบเสนอราคา.pdf")), "bad pdf response");
  });

  await check("history endpoint needs auth and returns only the asked room", async () => {
    assert((await fetch(BASE + "/bot/messages?roomId=" + USER)).status === 401, "no-auth not refused");
    const r = await fetch(BASE + "/bot/messages?roomId=" + USER, { headers: { authorization: "Bearer " + S.replySecret } });
    const j = await r.json();
    assert(j.messages.length >= 3 && j.messages.every((m) => !String(m.text ?? "").includes("group msg")), JSON.stringify(j).slice(0, 300));
    assert(j.messages.some((m) => m.fileUrl), "image link missing in history");
  });

  await check("room not in ALLOWED_ROOM_IDS: id recorded, content not stored, bot not woken", async () => {
    const n0 = rec.wakes.length;
    const r = await hook([msgEvent(groupSrc(GROUP_OFF), { id: "m-off", type: "text", text: "private chatter" }, "rt-off")]);
    assert(r.status === 200, "status " + r.status);
    await sleep(800);
    assert(sql("SELECT allowed FROM rooms WHERE id='" + GROUP_OFF + "'")[0]?.allowed === 0, "room not recorded as disabled");
    assert(sql("SELECT count(*) AS n FROM messages WHERE line_msg_id='m-off'")[0].n === 0, "content stored");
    assert(rec.wakes.length === n0, "bot woken");
    assert((await reply({ roomId: GROUP_OFF, text: "x" })).status === 404, "reply to disabled room allowed");
  });

  await check("bot webhook failure is recorded, LINE still gets 200", async () => {
    wakeStatus = 500;
    const r = await hook([msgEvent(userSrc, { id: "m-fail", type: "text", text: "bot down" }, "rt-5")]);
    assert(r.status === 200, "status " + r.status);
    await until(() => rec.wakes.find((x) => x.message.lineMessageId === "m-fail"));
    await sleep(300);
    const row = sql("SELECT w.status, w.error FROM wakes w JOIN messages m ON m.id = w.message_id WHERE m.line_msg_id='m-fail'")[0];
    assert(row?.status === 500 && row.error, JSON.stringify(row));
    wakeStatus = 200;
  });

  // ---------- outgoing saved files (POST /bot/upload) ----------
  const histOf = async (room) => (await (await fetch(BASE + "/bot/messages?roomId=" + room + "&limit=100", { headers: { authorization: "Bearer " + S.replySecret } })).json()).messages;
  const upload = (room, bytes, { type = "application/pdf", name, q = "", auth = "Bearer " + S.replySecret } = {}) =>
    fetch(BASE + "/bot/upload?roomId=" + encodeURIComponent(room) + (name ? "&fileName=" + encodeURIComponent(name) : "") + q,
      { method: "POST", headers: { "content-type": type, ...(auth ? { authorization: auth } : {}) }, body: bytes });
  const OUT = Buffer.from("%PDF-1.4\n% file the bot sends out\n%%EOF\n");
  const nFiles = () => sql("SELECT count(*) AS n FROM files WHERE direction='out'")[0].n;
  let outUrl, outId;

  await check("wake tells the bot how to upload while outgoing links are on", async () => {
    const w = rec.wakes.find((x) => x.message.lineMessageId === "m-1");
    assert(w.upload && w.upload.url.startsWith(BASE + "/bot/upload?roomId=" + USER) && w.upload.method === "POST", JSON.stringify(w.upload));
    assert(!Object.values(S).some((v) => JSON.stringify(w.upload).includes(v)), "secret in upload hint");
  });

  await check("upload: file is saved in R2, sent to the group as a text link, signed link returns the same bytes", async () => {
    const p0 = rec.log.length;
    const r = await upload(GROUP_OK, OUT, { name: "สรุป.pdf", q: "&caption=" + encodeURIComponent("here you go") });
    const j = await r.json();
    assert(r.status === 200 && j.ok && j.sent && j.as === "link" && j.url && j.fileId && j.size === OUT.length, r.status + " " + JSON.stringify(j));
    outUrl = j.url; outId = j.fileId;
    const row = sql("SELECT room_id, direction, status, content_type, file_name, size FROM files WHERE id='" + outId + "'")[0];
    assert(row.room_id === GROUP_OK && row.direction === "out" && row.status === "stored" && row.content_type === "application/pdf" && row.size === OUT.length, JSON.stringify(row));
    const f = await fetch(outUrl);
    const bytes = Buffer.from(await f.arrayBuffer());
    assert(f.status === 200 && bytes.equals(OUT), "download " + f.status);
    assert((f.headers.get("content-disposition") ?? "").includes(encodeURIComponent("สรุป.pdf")), "file name lost");
    assert(rec.log.length === p0 + 1, "LINE not called once");
    const p = rec.log.at(-1); // goes out as a reply when a fresh reply token exists, otherwise as a push
    assert(j.via === p.via && (p.via === "reply" || p.to === GROUP_OK), JSON.stringify(p));
    assert(p.messages.length === 1 && p.messages[0].type === "text" && p.messages[0].text.includes(outUrl) && p.messages[0].text.startsWith("here you go"), JSON.stringify(p));
  });

  await check("the room send is recorded and history carries a link for that file, only in that room", async () => {
    const h = await histOf(GROUP_OK);
    const m = h.find((x) => x.direction === "out" && x.file_id === outId);
    assert(m && m.type === "text" && m.sent_via === rec.log.find((x) => x.messages[0].text?.includes(outId)).via && m.fileUrl, JSON.stringify(m));
    assert(!String(m.text).includes("sig="), "signed link stored in message text");
    const f = await fetch(m.fileUrl);
    assert(f.status === 200 && Buffer.from(await f.arrayBuffer()).equals(OUT), "history link does not download the file");
    const other = await histOf(USER);
    assert(!other.some((x) => x.file_id === outId || (x.fileUrl ?? "").includes(outId)), "file leaked into another room's history");
  });

  await check("upload as=image sends a LINE image message with the signed link", async () => {
    const r = await upload(USER, PNG, { type: "image/png", name: "chart.png", q: "&as=image" });
    const j = await r.json();
    assert(r.status === 200 && j.sent && j.as === "image", r.status + " " + JSON.stringify(j));
    const p = rec.log.at(-1);
    assert((p.via === "reply" || p.to === USER) && p.messages[0].type === "image" && p.messages[0].originalContentUrl === j.url && p.messages[0].previewImageUrl === j.url, JSON.stringify(p));
    const f = await fetch(j.url);
    assert(f.status === 200 && f.headers.get("content-type") === "image/png" && Buffer.from(await f.arrayBuffer()).equals(PNG), "image bytes differ");
    const m = (await histOf(USER)).find((x) => x.type === "image" && x.direction === "out");
    assert(m && m.fileUrl, "image not in history with a link");
  });

  await check("upload of an image over plain http (local) falls back to a text link, as=link forces it", async () => {
    const a = await (await upload(USER, PNG, { type: "image/png", name: "a.png" })).json();
    assert(a.as === "link" && rec.log.at(-1).messages[0].type === "text", JSON.stringify(a));
    const b = await (await upload(USER, PNG, { type: "image/png", name: "b.png", q: "&as=link" })).json();
    assert(b.as === "link", JSON.stringify(b));
  });

  await check("upload with send=0 saves the file and returns a link, sends nothing", async () => {
    const p0 = rec.log.length, n0 = nFiles();
    const j = await (await upload(USER, OUT, { name: "later.pdf", q: "&send=0" })).json();
    assert(j.ok && j.sent === false && j.url && rec.log.length === p0 && nFiles() === n0 + 1, JSON.stringify(j));
    assert((await fetch(j.url)).status === 200, "link does not work");
  });

  await check("upload with no or wrong secret is rejected (401) and stores nothing", async () => {
    const n0 = nFiles(), p0 = rec.log.length;
    const a = await upload(GROUP_OK, OUT, { auth: null });
    const b = await upload(GROUP_OK, OUT, { auth: "Bearer wrong" });
    const c = await upload(GROUP_OK, OUT, { auth: S.replySecret });
    assert([a, b, c].every((x) => x.status === 401), [a.status, b.status, c.status].join("/"));
    assert(nFiles() === n0 && rec.log.length === p0, "something was stored or sent");
  });

  await check("upload to a room that is disabled or unknown is refused (404), nothing stored", async () => {
    const n0 = nFiles(), p0 = rec.log.length;
    const a = await upload(GROUP_OFF, OUT, { name: "x.pdf" });
    const b = await upload("Cunknown", OUT, { name: "x.pdf" });
    assert(a.status === 404 && b.status === 404, a.status + "/" + b.status);
    assert(nFiles() === n0 && rec.log.length === p0, "something was stored or sent");
  });

  await check("upload rejects an empty body, a bad 'as', and as=image for a non-image", async () => {
    const a = await upload(USER, "", { name: "e.pdf" });
    const b = await upload(USER, OUT, { q: "&as=banana" });
    const c = await upload(USER, OUT, { q: "&as=image" });
    assert(a.status === 400 && b.status === 400 && c.status === 400, [a.status, b.status, c.status].join("/"));
  });

  await check("upload over 50 MB is refused (413) and not stored", async () => {
    const n0 = nFiles();
    const r = await upload(USER, Buffer.alloc(50 * 1024 * 1024 + 1, 1), { type: "application/octet-stream", name: "big.bin" });
    assert(r.status === 413 && nFiles() === n0, r.status);
  });

  await check("if LINE refuses the send, nothing stays saved and the bot gets 502", async () => {
    const n0 = nFiles(), h0 = (await histOf(USER)).length;
    pushFail = true;
    const r = await upload(USER, OUT, { name: "fails.pdf" });
    pushFail = false;
    assert(r.status === 502, "status " + r.status);
    assert(sql("SELECT count(*) AS n FROM files WHERE file_name='fails.pdf' AND status='failed'")[0].n === 1, "file not marked failed");
    assert((await histOf(USER)).length === h0, "history changed");
    assert(nFiles() === n0 + 1, "row count"); // the failed row exists, status failed
  });

  await check("OUTGOING_FILE_LINKS=off: upload is refused (403) and sends nothing; incoming and earlier links still work", async () => {
    await stopDev(); // restart the Worker with the switch off; the local D1 and R2 data stay
    writeFileSync(DEV_VARS, readFileSync(DEV_VARS, "utf8") + "OUTGOING_FILE_LINKS=off\n", { mode: 0o600 });
    await startDev();
    const n0 = nFiles(), p0 = rec.log.length;
    const a = await upload(GROUP_OK, OUT, { name: "off2.pdf" });
    const b = await upload(USER, PNG, { type: "image/png", q: "&as=image" });
    assert(a.status === 403 && b.status === 403 && nFiles() === n0 && rec.log.length === p0, "something was stored or sent");
    assert((await upload(GROUP_OK, OUT, { auth: "Bearer wrong" })).status === 401, "wrong secret should still be 401");
    for (const u of [imgUrl, outUrl]) { const f = await fetch(u); assert(f.status === 200, "link stopped working: " + f.status); await f.arrayBuffer(); }
    assert((await reply({ roomId: GROUP_OK, text: "plain reply still works" })).status === 200, "/bot/reply broke");
    const w0 = rec.wakes.length;
    await hook([msgEvent(userSrc, { id: "img-off", type: "image", contentProvider: { type: "line" } }, "rt-off")]);
    const w = await until(() => rec.wakes.find((x) => x.message.lineMessageId === "img-off"));
    assert(w?.message.file?.stored && w.upload === null, "incoming file or wake wrong while off: " + JSON.stringify(w?.upload));
    const f = await fetch(w.message.file.url);
    assert(f.status === 200 && Buffer.from(await f.arrayBuffer()).equals(PNG), "incoming file link broke");
    assert((await histOf(GROUP_OK)).some((x) => x.file_id === outId && x.fileUrl), "history lost the earlier link");
  });

  await check("mock saw no bad credentials from the Worker", async () => assert(rec.badAuth === 0, rec.badAuth + " bad-auth calls"));
  await check("no test secret appears in wrangler dev output", async () => assert(!Object.values(S).some((v) => devLog.includes(v)), "secret in log"));
}

main().catch((e) => { console.error("SETUP ERROR: " + e.message); results.push(["setup", false]); }).finally(async () => {
  try { if (dev) process.kill(-dev.pid, "SIGTERM"); } catch {}
  mock.close();
  rmSync(DEV_VARS, { force: true });
  await sleep(500);
  const failed = results.filter((r) => !r[1]).length;
  console.log("\n" + (results.length - failed) + "/" + results.length + " passed");
  process.exit(failed ? 1 : 0);
});
