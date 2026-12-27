import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Wright Board Sync Service
// One board document per family. The family sync code IS the credential:
// the server only ever stores sha256(code) as the board key, never the code.
// Store: GitHub Contents API (private repo, one JSON file per board) when
// GH_TOKEN is set; otherwise a local data directory (dev / fallback).
// Parts: board sync (/v1/board), calendar feed proxy (/v1/feed), tester
// leads (/v1/lead), trial reminders (/v1/remind), intake bridge
// (/v1/request, /v1/requests,
// /v1/requests/ack), dev-site feedback (/v1/feedback, /v1/feedback/ack).
// Run: node server.js   Test: npm test (node test.js).

const PORT = process.env.PORT || 10000;
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const GH_TOKEN = process.env.GH_TOKEN || "";
const GH_REPO = process.env.GH_REPO || ""; // "owner/repo"
const GH_API = process.env.GH_API_BASE || "https://api.github.com";
// Branch the Git Data calls in ghPutBinary must name explicitly. The
// Contents API never names one (it writes to the repo's default), but
// refs, trees, and commits are addressed by branch, so it is config
// here with the default both repos were created with. We deliberately
// do NOT discover it by reading repo metadata: the fine-grained store
// token carries Contents access only, and that metadata read is
// exactly what 404'd and crashed the first feedback deploy.
const GH_BRANCH = process.env.GH_BRANCH || "main";
// Cap kept under GitHub's 1 MB Contents-API read limit so a stored board
// is always readable back after a restart (Codex review finding 5).
const MAX_BODY = 900 * 1024;
const MAX_STORED = 950 * 1024;
const CACHE_MAX = 300; // LRU cap on cached boards (finding 4)

function boardKey(code) {
  return crypto.createHash("sha256").update(code, "utf8").digest("hex");
}

// Code policy (finding 1): at least 14 chars, at least 3 dash-separated
// parts, at least 4 digits. The app generates word-word-word-#### codes.
function validCode(code) {
  if (typeof code !== "string" || code.length < 14 || code.length > 128) return false;
  const parts = code.split("-");
  if (parts.length < 3) return false;
  const digits = (code.match(/\d/g) || []).length;
  return digits >= 4;
}

// ---------- stores ----------
const memCache = new Map(); // key -> {version, updatedAt, doc}; LRU-ordered

function cacheGet(key) {
  const v = memCache.get(key);
  if (v !== undefined) {
    memCache.delete(key);
    memCache.set(key, v);
  }
  return v;
}
function cacheSet(key, value) {
  memCache.delete(key);
  memCache.set(key, value);
  while (memCache.size > CACHE_MAX) {
    memCache.delete(memCache.keys().next().value);
  }
}

// Per-key write queue: serializes the read-check-write cycle per board so
// two saves for the same family cannot interleave (finding 3).
const writeQueues = new Map();
function enqueueWrite(key, fn) {
  const prev = writeQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  writeQueues.set(key, next);
  // Cleanup observes both outcomes through .then: a bare .finally()
  // would create a second promise that rejects whenever the write
  // does, and an unobserved rejection crashes the process (Node's
  // default), taking every route down with the one failed write.
  const cleanup = () => {
    if (writeQueues.get(key) === next) writeQueues.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}

async function ghRequest(method, urlPath, body) {
  const res = await fetch(`${GH_API}/repos/${GH_REPO}/contents/${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "wright-board-sync",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res;
}

async function storeGet(key) {
  const cached = cacheGet(key);
  if (cached) return cached;
  let record = null;
  if (GH_TOKEN && GH_REPO) {
    const res = await ghRequest("GET", `boards/${key}.json`);
    if (res.status === 200) {
      const data = await res.json();
      if (!data.content) throw new Error("github content missing (file too large?)");
      const text = Buffer.from(data.content, "base64").toString("utf8");
      record = JSON.parse(text);
      record._sha = data.sha;
    }
  } else {
    const file = path.join(DATA_DIR, `${key}.json`);
    if (fs.existsSync(file)) record = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  if (record) cacheSet(key, record);
  return record;
}

// Persist FIRST, cache only on success (finding 2): a failed write must
// never become the served copy, and any doubt invalidates the cache so the
// next read goes back to the store of record.
async function storePut(key, record) {
  const payload = JSON.stringify({
    version: record.version,
    updatedAt: record.updatedAt,
    doc: record.doc,
  });
  if (Buffer.byteLength(payload, "utf8") > MAX_STORED) {
    throw new Error("stored_too_large");
  }
  try {
    if (GH_TOKEN && GH_REPO) {
      const body = {
        message: `board update v${record.version}`,
        content: Buffer.from(payload, "utf8").toString("base64"),
      };
      if (record._sha) body.sha = record._sha;
      const res = await ghRequest("PUT", `boards/${key}.json`, body);
      if (res.status === 200 || res.status === 201) {
        const data = await res.json();
        record._sha = data.content.sha;
      } else {
        const text = await res.text();
        throw new Error(`github put failed ${res.status}: ${text.slice(0, 200)}`);
      }
    } else {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = path.join(DATA_DIR, `${key}.json.tmp`);
      fs.writeFileSync(tmp, payload);
      fs.renameSync(tmp, path.join(DATA_DIR, `${key}.json`));
    }
  } catch (err) {
    memCache.delete(key);
    throw err;
  }
  cacheSet(key, record);
}

// ---------- http ----------
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-Family-Code, X-Bridge-Key",
    "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let overflow = false;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        overflow = true; // keep draining so the 413 can be sent cleanly
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (overflow) reject(new Error("too_large"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

// Simple per-IP rate limit: 120 requests / minute. Behind Render's proxy,
// the last X-Forwarded-For entry is the one the proxy itself appended.
const hits = new Map();
function clientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (xff) {
    const parts = String(xff).split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket.remoteAddress || "?";
}
function rateLimited(ip) {
  const now = Date.now();
  if (hits.size > 5000) {
    for (const [k, v] of hits) {
      if (!v.some((t) => now - t < 60000)) hits.delete(k);
    }
  }
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 120;
}

// ---------- calendar feed proxy ----------
// Browser apps cannot fetch most calendar providers' iCal links directly
// (Google/Outlook send no CORS headers), so the app may ask this service to
// fetch a feed server-side. The family code header (format-checked only,
// never stored here) keeps it from being an anonymous open proxy.
const FEED_CACHE = new Map(); // url -> {at, text}; 5-minute TTL, capped
const FEED_TTL = 5 * 60 * 1000;
const FEED_MAX = 2 * 1024 * 1024;

function sendText(res, status, text, contentType) {
  res.writeHead(status, {
    "Content-Type": contentType || "text/calendar; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-Family-Code",
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
  });
  res.end(text);
}

function feedUrlAllowed(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return null;
  // Block private / loopback / link-local IP literals (SSRF guard).
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return null;
    if (a === 172 && b >= 16 && b <= 31) return null;
    if (a === 192 && b === 168) return null;
    if (a === 169 && b === 254) return null;
  }
  if (host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) return null;
  return u;
}

async function handleFeed(req, res, url) {
  const ip = clientIp(req);
  if (rateLimited(ip)) return send(res, 429, { error: "rate_limited" });
  const code = req.headers["x-family-code"];
  if (!validCode(code)) return send(res, 401, { error: "bad_code" });
  const target = feedUrlAllowed(url.searchParams.get("url") || "");
  if (!target) return send(res, 400, { error: "bad_url" });
  const href = target.href;
  const cached = FEED_CACHE.get(href);
  if (cached && Date.now() - cached.at < FEED_TTL) {
    return sendText(res, 200, cached.text);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const upstream = await fetch(href, {
      signal: ctrl.signal,
      headers: { "User-Agent": "WrightBoard/1.0", Accept: "text/calendar, text/plain, */*" },
    });
    if (!upstream.ok) return send(res, 502, { error: "feed_fetch_failed", upstream: upstream.status });
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length > FEED_MAX) return send(res, 413, { error: "too_large" });
    const text = buf.toString("utf8");
    if (!text.includes("BEGIN:VCALENDAR")) return send(res, 502, { error: "not_a_calendar" });
    FEED_CACHE.set(href, { at: Date.now(), text });
    if (FEED_CACHE.size > 100) FEED_CACHE.delete(FEED_CACHE.keys().next().value);
    return sendText(res, 200, text);
  } catch {
    return send(res, 502, { error: "feed_fetch_failed" });
  } finally {
    clearTimeout(timer);
  }
}

// ---------- tester leads ----------
// A trial start posts one lead: the tester's email plus the family code
// just created, so the code can be emailed back as their backup. Stored
// one file per lead under leads/, keyed by sha256(email); the plaintext
// code lives only in that private store, same as a board doc does.
async function leadPut(key, lead) {
  const payload = JSON.stringify(lead);
  if (GH_TOKEN && GH_REPO) {
    let sha;
    const existing = await ghRequest("GET", `leads/${key}.json`);
    if (existing.status === 200) {
      const d = await existing.json();
      sha = d.sha;
    }
    const body = {
      message: "tester lead",
      content: Buffer.from(payload, "utf8").toString("base64"),
    };
    if (sha) body.sha = sha;
    const res = await ghRequest("PUT", `leads/${key}.json`, body);
    if (res.status !== 200 && res.status !== 201) {
      const text = await res.text();
      throw new Error(`github lead put failed ${res.status}: ${text.slice(0, 200)}`);
    }
  } else {
    const dir = path.join(DATA_DIR, "leads");
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${key}.json.tmp`);
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, path.join(dir, `${key}.json`));
  }
}

async function handleLead(req, res) {
  const ip = clientIp(req);
  if (rateLimited(ip)) return send(res, 429, { error: "rate_limited" });
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(res, 400, { error: "bad_json" });
  }
  const email = String((body && body.email) || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))
    return send(res, 400, { error: "bad_email" });
  if (!validCode(body && body.code)) return send(res, 401, { error: "bad_code" });
  const lead = {
    email,
    name: String(body.name || "").slice(0, 80),
    household: String(body.household || "").slice(0, 120),
    code: body.code,
    at: new Date().toISOString(),
  };
  const key = boardKey(email);
  await enqueueWrite("lead:" + key, () => leadPut(key, lead));
  return send(res, 200, { ok: true });
}

// ---------- trial reminders ----------
// The landing page's "Almost ready" dialog offers an email reminder for
// when trials open. A visitor posts just an email (no family code exists
// yet), stored one file per signup under remind/, keyed by sha256(email),
// in the same private store as boards and leads.
async function remindPut(key, entry) {
  const payload = JSON.stringify(entry);
  if (GH_TOKEN && GH_REPO) {
    let sha;
    const existing = await ghRequest("GET", `remind/${key}.json`);
    if (existing.status === 200) {
      const d = await existing.json();
      sha = d.sha;
    }
    const body = {
      message: "trial reminder",
      content: Buffer.from(payload, "utf8").toString("base64"),
    };
    if (sha) body.sha = sha;
    const res = await ghRequest("PUT", `remind/${key}.json`, body);
    if (res.status !== 200 && res.status !== 201) {
      const text = await res.text();
      throw new Error(`github remind put failed ${res.status}: ${text.slice(0, 200)}`);
    }
  } else {
    const dir = path.join(DATA_DIR, "remind");
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${key}.json.tmp`);
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, path.join(dir, `${key}.json`));
  }
}

async function handleRemind(req, res) {
  const ip = clientIp(req);
  if (rateLimited(ip)) return send(res, 429, { error: "rate_limited" });
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(res, 400, { error: "bad_json" });
  }
  const email = String((body && body.email) || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))
    return send(res, 400, { error: "bad_email" });
  // Optional attribution: an affiliate code from the link (?ref=) or a name
  // the visitor typed into "Who referred you?". Plain text, capped, never
  // required; it rides along so the signup can be credited later.
  const referrer = String((body && body.referrer) || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 80);
  const entry = { email, at: new Date().toISOString() };
  if (referrer) entry.referrer = referrer;
  const key = boardKey(email);
  await enqueueWrite("remind:" + key, () => remindPut(key, entry));
  return send(res, 200, { ok: true });
}

// ---------- intake bridge ----------
// The bridge is Ketera's door into the MotherBoard Studio pipeline. An
// intake agent she talks to (a Pickaxe agent with a webhook action) posts
// one structured request per filing; Luna's sweep lists unprocessed
// filings, turns each into a Studio request, and acks it here. Requests
// are stored one file per filing under bridge/ in the same private store
// as boards and leads. The bridge key is a shared secret held only in
// this service's environment (BRIDGE_KEY) and in the intake agent's
// action config; while it is unset the bridge routes answer 503 and the
// rest of the service is unaffected.
const BRIDGE_KEY = process.env.BRIDGE_KEY || "";
const BRIDGE_AREAS = ["board", "calendar", "homeschool", "messages", "design", "other"];
const BRIDGE_MAX_LINKS = 10;
const BRIDGE_LIST_CAP = 50;

// Constant-time key check; a length mismatch is a miss, never an error.
function bridgeAuthed(req) {
  const given = String(req.headers["x-bridge-key"] || "");
  if (!BRIDGE_KEY || !given) return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(BRIDGE_KEY, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Filing ids are timestamps plus random hex, so the ack route can accept
// an id without ever letting it become a path.
function bridgeIdValid(id) {
  return typeof id === "string" && /^[a-z0-9-]{8,80}$/.test(id);
}

async function bridgePut(id, filing) {
  const payload = JSON.stringify(filing);
  if (GH_TOKEN && GH_REPO) {
    let sha;
    const existing = await ghRequest("GET", `bridge/${id}.json`);
    if (existing.status === 200) {
      const d = await existing.json();
      sha = d.sha;
    }
    const body = {
      message: "bridge filing",
      content: Buffer.from(payload, "utf8").toString("base64"),
    };
    if (sha) body.sha = sha;
    const res = await ghRequest("PUT", `bridge/${id}.json`, body);
    if (res.status !== 200 && res.status !== 201) {
      const text = await res.text();
      throw new Error(`github bridge put failed ${res.status}: ${text.slice(0, 200)}`);
    }
  } else {
    const dir = path.join(DATA_DIR, "bridge");
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${id}.json.tmp`);
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, path.join(dir, `${id}.json`));
  }
}

async function bridgeGet(id) {
  if (GH_TOKEN && GH_REPO) {
    const res = await ghRequest("GET", `bridge/${id}.json`);
    if (res.status !== 200) return null;
    const data = await res.json();
    if (!data.content) return null;
    return JSON.parse(Buffer.from(data.content, "base64").toString("utf8"));
  }
  const file = path.join(DATA_DIR, "bridge", `${id}.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Ids of every stored filing, oldest name first. The GitHub Contents API
// answers a directory path with an entry list; the local store reads its
// bridge directory. Either way the sweep sees the same shape.
async function bridgeListIds() {
  if (GH_TOKEN && GH_REPO) {
    const res = await ghRequest("GET", "bridge");
    if (res.status === 404) return [];
    if (res.status !== 200) throw new Error(`github bridge list failed ${res.status}`);
    const entries = await res.json();
    if (!Array.isArray(entries)) return [];
    return entries
      .filter((e) => e && typeof e.name === "string" && e.name.endsWith(".json"))
      .map((e) => e.name.slice(0, -5))
      .sort();
  }
  const dir = path.join(DATA_DIR, "bridge");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .map((n) => n.slice(0, -5))
    .sort();
}

async function handleBridgeCreate(req, res) {
  const ip = clientIp(req);
  if (rateLimited(ip)) return send(res, 429, { error: "rate_limited" });
  if (!BRIDGE_KEY) return send(res, 503, { error: "bridge_not_configured" });
  if (!bridgeAuthed(req)) return send(res, 401, { error: "bad_bridge_key" });
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(res, 400, { error: "bad_json" });
  }
  const title = String((body && body.title) || "").trim().slice(0, 120);
  const prompt = String((body && body.prompt) || "").trim().slice(0, 4000);
  const area = BRIDGE_AREAS.includes(body && body.area) ? body.area : "other";
  const from = String((body && body.from) || "").trim().slice(0, 80) || "Ketera";
  if (!title || !prompt) return send(res, 400, { error: "missing_title_or_prompt" });
  const links = [];
  if (Array.isArray(body && body.links)) {
    for (const raw of body.links.slice(0, BRIDGE_MAX_LINKS)) {
      const s = String(raw || "").trim().slice(0, 500);
      if (!s) continue;
      let u;
      try {
        u = new URL(s);
      } catch {
        continue;
      }
      if (u.protocol === "https:" || u.protocol === "http:") links.push(s);
    }
  }
  const filing = {
    id: `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    at: new Date().toISOString(),
    from,
    title,
    area,
    prompt,
    links,
    processed: false,
  };
  await enqueueWrite("bridge:" + filing.id, () => bridgePut(filing.id, filing));
  return send(res, 201, { ok: true, id: filing.id });
}

async function handleBridgeList(req, res) {
  if (!BRIDGE_KEY) return send(res, 503, { error: "bridge_not_configured" });
  if (!bridgeAuthed(req)) return send(res, 401, { error: "bad_bridge_key" });
  const ids = await bridgeListIds();
  const pending = [];
  for (const id of ids) {
    if (pending.length >= BRIDGE_LIST_CAP) break;
    const filing = await bridgeGet(id);
    if (filing && !filing.processed) pending.push(filing);
  }
  return send(res, 200, { ok: true, requests: pending });
}

async function handleBridgeAck(req, res) {
  if (!BRIDGE_KEY) return send(res, 503, { error: "bridge_not_configured" });
  if (!bridgeAuthed(req)) return send(res, 401, { error: "bad_bridge_key" });
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(res, 400, { error: "bad_json" });
  }
  const id = body && body.id;
  if (!bridgeIdValid(id)) return send(res, 400, { error: "bad_id" });
  const outcome = await enqueueWrite("bridge:" + id, async () => {
    const filing = await bridgeGet(id);
    if (!filing) return { status: 404, body: { error: "no_such_filing" } };
    filing.processed = true;
    filing.processedAt = new Date().toISOString();
    await bridgePut(id, filing);
    return { status: 200, body: { ok: true } };
  });
  return send(res, outcome.status, outcome.body);
}

// ---------- feedback ----------
// The feedback widget lives on the dev site (dev.mothering.app). A
// tester writes a note, optionally with a screenshot, and the filing
// lands in the same private store as boards, leads, and bridge filings
// so Luna's sweep can pick it up, triage it, and ack it. The posting
// browser holds no bridge key (it is a public page), so the POST route
// is defended instead by an exact-origin check, strict field limits, a
// tight per-IP rate limit, and a body cap. The list and ack routes are
// operator-only and reuse the bridge key with the same 503 behavior
// while it is unset.
const FEEDBACK_ORIGIN = "https://dev.mothering.app";
const FEEDBACK_MAX_BODY = 2 * 1024 * 1024; // 2 MB: note JSON plus one base64 screenshot
const FEEDBACK_NOTE_MAX = 2000;
const FEEDBACK_PAGE_MAX = 200;
const FEEDBACK_THEME_MAX = 80;
const FEEDBACK_VIEWPORT_MAX = 80;
const FEEDBACK_RATE_MAX = 10; // filings per window per IP
const FEEDBACK_RATE_WINDOW = 10 * 60 * 1000; // 10 minutes
const FEEDBACK_LIST_CAP = 50; // mirrors BRIDGE_LIST_CAP
// The Contents API refuses a single-file PUT whose content is over
// 1 MB, so screenshots up to that size ride the Contents API like every
// other store write here. A decoded screenshot between 1 MB and the
// 100 MB blob ceiling goes through the Git blobs/trees API instead:
// create a blob, point a one-entry tree at it, commit, move the ref.
// Local-store filings have no size split at all; the file just lands
// on disk next to the metadata.
const GH_CONTENTS_PUT_MAX = 1024 * 1024; // 1 MB Contents API single-file PUT limit
const GH_BLOB_MAX = 100 * 1024 * 1024; // 100 MB GitHub git blob ceiling

// The caller's page must be on the dev site. Origin is an exact match;
// Referer may carry a path, so only its origin part is compared.
function feedbackOriginOk(req) {
  const origin = req.headers.origin;
  if (origin) return origin === FEEDBACK_ORIGIN;
  const referer = req.headers.referer;
  if (referer) {
    try {
      return new URL(referer).origin === FEEDBACK_ORIGIN;
    } catch {
      return false;
    }
  }
  return false;
}

// Body reader with a caller-chosen cap. readBody above is sized for
// board docs; feedback bodies carry a base64 screenshot, so they get
// their own limit. Same drain-then-413 behavior as readBody.
function readBodyCapped(req, cap) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let overflow = false;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > cap) {
        overflow = true; // keep draining so the 413 can be sent cleanly
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (overflow) reject(new Error("too_large"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

// Feedback gets its own small bucket, separate from the general rate
// limit: a public unauthenticated route should be far stingier than the
// family-code routes. Counts only filings that passed the origin check.
const feedbackHits = new Map(); // ip -> [timestamps]
function feedbackRateLimited(ip) {
  const now = Date.now();
  if (feedbackHits.size > 5000) {
    for (const [k, v] of feedbackHits) {
      if (!v.some((t) => now - t < FEEDBACK_RATE_WINDOW)) feedbackHits.delete(k);
    }
  }
  const arr = (feedbackHits.get(ip) || []).filter((t) => now - t < FEEDBACK_RATE_WINDOW);
  arr.push(now);
  feedbackHits.set(ip, arr);
  return arr.length > FEEDBACK_RATE_MAX;
}

// Validate and decode the optional screenshot. Only a jpeg data URL is
// accepted; anything else is a 400, never a silent drop, so the widget
// can tell the tester the shot did not attach. Returns null when no
// screenshot was sent, a Buffer when one was, or the string "bad" when
// one was sent but is not a well-formed jpeg data URL.
function feedbackScreenshot(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "bad";
  const m = raw.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) return "bad";
  const buf = Buffer.from(m[1], "base64");
  if (buf.length === 0) return "bad";
  return buf;
}

// One GitHub REST call against the repo root (not the Contents API
// paths ghRequest builds). Used only by the large-screenshot route.
async function ghRepoRequest(method, urlPath, body) {
  return fetch(`${GH_API}/repos/${GH_REPO}/${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "wright-board-sync",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

// Store one binary file in the data repo at repoPath. Small files use
// the Contents API, matching every other write in this service; files
// over its 1 MB PUT limit go through blobs/trees/commits so a big
// screenshot is stored whole, never downscaled. Returns the stored
// path. Throws on any GitHub failure so the filing is not half-saved.
async function ghPutBinary(repoPath, buf, message) {
  if (buf.length <= GH_CONTENTS_PUT_MAX) {
    let sha;
    const existing = await ghRequest("GET", repoPath);
    if (existing.status === 200) {
      const d = await existing.json();
      sha = d.sha;
    }
    const body = { message, content: buf.toString("base64") };
    if (sha) body.sha = sha;
    const res = await ghRequest("PUT", repoPath, body);
    if (res.status !== 200 && res.status !== 201) {
      const text = await res.text();
      throw new Error(`github binary put failed ${res.status}: ${text.slice(0, 200)}`);
    }
    return repoPath;
  }
  if (buf.length > GH_BLOB_MAX) throw new Error("screenshot_too_large_for_store");
  // Large route: blob, then a tree that adds just this path on top of
  // the current head tree, then a commit, then move the default branch.
  const blobRes = await ghRepoRequest("POST", "git/blobs", {
    content: buf.toString("base64"),
    encoding: "base64",
  });
  if (blobRes.status !== 201) {
    const text = await blobRes.text();
    throw new Error(`github blob create failed ${blobRes.status}: ${text.slice(0, 200)}`);
  }
  const blob = await blobRes.json();
  // Only Git Data endpoints from here: ref, commit, tree, commit, ref.
  // No repo metadata read anywhere in this path (see GH_BRANCH).
  const branch = GH_BRANCH;
  const refRes = await ghRepoRequest("GET", `git/ref/heads/${branch}`);
  if (refRes.status !== 200) throw new Error(`github ref read failed ${refRes.status}`);
  const ref = await refRes.json();
  const headSha = ref.object.sha;
  const headCommitRes = await ghRepoRequest("GET", `git/commits/${headSha}`);
  if (headCommitRes.status !== 200) throw new Error(`github commit read failed ${headCommitRes.status}`);
  const headCommit = await headCommitRes.json();
  const treeRes = await ghRepoRequest("POST", "git/trees", {
    base_tree: headCommit.tree.sha,
    tree: [{ path: repoPath, mode: "100644", type: "blob", sha: blob.sha }],
  });
  if (treeRes.status !== 201) {
    const text = await treeRes.text();
    throw new Error(`github tree create failed ${treeRes.status}: ${text.slice(0, 200)}`);
  }
  const tree = await treeRes.json();
  const commitRes = await ghRepoRequest("POST", "git/commits", {
    message,
    tree: tree.sha,
    parents: [headSha],
  });
  if (commitRes.status !== 201) {
    const text = await commitRes.text();
    throw new Error(`github commit create failed ${commitRes.status}: ${text.slice(0, 200)}`);
  }
  const commit = await commitRes.json();
  const updateRes = await ghRepoRequest("PATCH", `git/refs/heads/${branch}`, { sha: commit.sha });
  if (updateRes.status !== 200) throw new Error(`github ref update failed ${updateRes.status}`);
  return repoPath;
}

// Write a feedback metadata filing, mirroring bridgePut: Contents API
// in GitHub mode, atomic rename in the local store.
async function feedbackPut(id, filing) {
  const payload = JSON.stringify(filing);
  if (GH_TOKEN && GH_REPO) {
    let sha;
    const existing = await ghRequest("GET", `feedback/${id}.json`);
    if (existing.status === 200) {
      const d = await existing.json();
      sha = d.sha;
    }
    const body = {
      message: "feedback filing",
      content: Buffer.from(payload, "utf8").toString("base64"),
    };
    if (sha) body.sha = sha;
    const res = await ghRequest("PUT", `feedback/${id}.json`, body);
    if (res.status !== 200 && res.status !== 201) {
      const text = await res.text();
      throw new Error(`github feedback put failed ${res.status}: ${text.slice(0, 200)}`);
    }
  } else {
    const dir = path.join(DATA_DIR, "feedback");
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${id}.json.tmp`);
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, path.join(dir, `${id}.json`));
  }
}

// Read one feedback filing back, mirroring bridgeGet.
async function feedbackGet(id) {
  if (GH_TOKEN && GH_REPO) {
    const res = await ghRequest("GET", `feedback/${id}.json`);
    if (res.status !== 200) return null;
    const data = await res.json();
    if (!data.content) return null;
    return JSON.parse(Buffer.from(data.content, "base64").toString("utf8"));
  }
  const file = path.join(DATA_DIR, "feedback", `${id}.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Ids of every stored feedback filing, oldest name first. Mirrors
// bridgeListIds; screenshot files (.jpg) are skipped by the .json
// filter, exactly as the bridge list skips nothing but filings.
async function feedbackListIds() {
  if (GH_TOKEN && GH_REPO) {
    const res = await ghRequest("GET", "feedback");
    if (res.status === 404) return [];
    if (res.status !== 200) throw new Error(`github feedback list failed ${res.status}`);
    const entries = await res.json();
    if (!Array.isArray(entries)) return [];
    return entries
      .filter((e) => e && typeof e.name === "string" && e.name.endsWith(".json"))
      .map((e) => e.name.slice(0, -5))
      .sort();
  }
  const dir = path.join(DATA_DIR, "feedback");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .map((n) => n.slice(0, -5))
    .sort();
}

// Store a decoded screenshot as its own .jpg file beside the metadata.
// The screenshot is a separate file on purpose: the metadata list read
// stays small, and acking a filing never touches the image.
async function feedbackPutScreenshot(id, buf) {
  const repoPath = `feedback/${id}.jpg`;
  if (GH_TOKEN && GH_REPO) {
    return ghPutBinary(repoPath, buf, "feedback screenshot");
  }
  const dir = path.join(DATA_DIR, "feedback");
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${id}.jpg.tmp`);
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, path.join(dir, `${id}.jpg`));
  return repoPath;
}

// Normalize the optional viewport field: an object with numeric width
// and height is kept as numbers, a short string is kept as-is, anything
// else is dropped rather than stored raw.
function feedbackViewport(raw) {
  if (raw && typeof raw === "object") {
    const w = Number(raw.width);
    const h = Number(raw.height);
    if (Number.isFinite(w) && Number.isFinite(h)) return { width: w, height: h };
    return undefined;
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim().slice(0, FEEDBACK_VIEWPORT_MAX);
  return undefined;
}

// Feedback responses carry CORS headers scoped to the dev site only.
// send() above opens the board routes to any origin because the family
// code is the credential there; on this public route the origin is part
// of the defense, so the allow-origin header names exactly one origin
// and is only sent when the caller actually came from it.
function sendFeedback(req, res, status, obj) {
  const body = JSON.stringify(obj);
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
  if (feedbackOriginOk(req)) headers["Access-Control-Allow-Origin"] = FEEDBACK_ORIGIN;
  res.writeHead(status, headers);
  res.end(body);
}

// POST /v1/feedback: public, origin-gated. The screenshot is stored
// first so a filing never points at an image that failed to save.
// The whole flow sits in one try: any store failure becomes a plain
// 500 store_failed, never a throw. The router returns its handlers
// without awaiting them, so a rejection escaping this function would
// be an unhandled rejection and crash the process, board routes
// included; that is exactly how the first version died on a >1 MB
// screenshot whose storage path threw.
async function handleFeedbackCreate(req, res) {
  try {
    if (!feedbackOriginOk(req)) return sendFeedback(req, res, 403, { error: "bad_origin" });
    const ip = clientIp(req);
    if (feedbackRateLimited(ip)) return sendFeedback(req, res, 429, { error: "rate_limited" });
    let raw;
    try {
      raw = await readBodyCapped(req, FEEDBACK_MAX_BODY);
    } catch (err) {
      // Answered here, not by the top-level catch, so the 413 keeps the
      // feedback CORS headers instead of the board routes' wildcard.
      if (err && err.message === "too_large") return sendFeedback(req, res, 413, { error: "too_large" });
      throw err;
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendFeedback(req, res, 400, { error: "bad_json" });
    }
    const note = String((body && body.note) || "").trim().slice(0, FEEDBACK_NOTE_MAX);
    if (!note) return sendFeedback(req, res, 400, { error: "missing_note" });
    const shot = feedbackScreenshot(body && body.screenshot);
    if (shot === "bad") return sendFeedback(req, res, 400, { error: "bad_screenshot" });
    const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    let screenshotPath = null;
    if (shot) screenshotPath = await feedbackPutScreenshot(id, shot);
    const filing = {
      id,
      at: new Date().toISOString(),
      note,
      page: String((body && body.page) || "").trim().slice(0, FEEDBACK_PAGE_MAX),
      processed: false,
    };
    const theme = String((body && body.theme) || "").trim().slice(0, FEEDBACK_THEME_MAX);
    if (theme) filing.theme = theme;
    const viewport = feedbackViewport(body && body.viewport);
    if (viewport !== undefined) filing.viewport = viewport;
    if (screenshotPath) filing.screenshot = screenshotPath;
    await enqueueWrite("feedback:" + id, () => feedbackPut(id, filing));
    return sendFeedback(req, res, 201, { ok: true, id });
  } catch (err) {
    console.error(err);
    return sendFeedback(req, res, 500, { error: "store_failed" });
  }
}

// GET /v1/feedback: operator list of unacked filings, same shape and
// same key gate as GET /v1/requests. Wrapped like create: a store
// read failure is a 500 store_failed, never an escaping throw.
async function handleFeedbackList(req, res) {
  try {
    if (!BRIDGE_KEY) return send(res, 503, { error: "bridge_not_configured" });
    if (!bridgeAuthed(req)) return send(res, 401, { error: "bad_bridge_key" });
    const ids = await feedbackListIds();
    const pending = [];
    for (const id of ids) {
      if (pending.length >= FEEDBACK_LIST_CAP) break;
      const filing = await feedbackGet(id);
      if (filing && !filing.processed) pending.push(filing);
    }
    return send(res, 200, { ok: true, feedback: pending });
  } catch (err) {
    console.error(err);
    return send(res, 500, { error: "store_failed" });
  }
}

// POST /v1/feedback/ack: mark one filing processed. Only the metadata
// file is rewritten; the screenshot file is left exactly as stored.
// Wrapped like create: a store failure is a 500 store_failed, never
// an escaping throw (the ack's write rides enqueueWrite, whose own
// rejection hygiene is handled in enqueueWrite itself).
async function handleFeedbackAck(req, res) {
  try {
    if (!BRIDGE_KEY) return send(res, 503, { error: "bridge_not_configured" });
    if (!bridgeAuthed(req)) return send(res, 401, { error: "bad_bridge_key" });
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(res, 400, { error: "bad_json" });
    }
    const id = body && body.id;
    if (!bridgeIdValid(id)) return send(res, 400, { error: "bad_id" });
    const outcome = await enqueueWrite("feedback:" + id, async () => {
      const filing = await feedbackGet(id);
      if (!filing) return { status: 404, body: { error: "no_such_filing" } };
      filing.processed = true;
      filing.processedAt = new Date().toISOString();
      await feedbackPut(id, filing);
      return { status: 200, body: { ok: true } };
    });
    return send(res, outcome.status, outcome.body);
  } catch (err) {
    if (err && err.message === "too_large") return send(res, 413, { error: "too_large" });
    console.error(err);
    return send(res, 500, { error: "store_failed" });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    // The feedback preflight gets the scoped CORS answer, not the
    // wildcard one the board routes use; every other OPTIONS keeps the
    // long-standing generic reply.
    if (req.method === "OPTIONS" && url.pathname === "/v1/feedback")
      return sendFeedback(req, res, 204, {});
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (url.pathname === "/health") return send(res, 200, { ok: true });
    if (url.pathname === "/v1/feed" && req.method === "GET") return handleFeed(req, res, url);
    if (url.pathname === "/v1/lead" && req.method === "POST") return handleLead(req, res);
    if (url.pathname === "/v1/remind" && req.method === "POST") return handleRemind(req, res);
    if (url.pathname === "/v1/request" && req.method === "POST") return handleBridgeCreate(req, res);
    if (url.pathname === "/v1/requests" && req.method === "GET") return handleBridgeList(req, res);
    if (url.pathname === "/v1/requests/ack" && req.method === "POST") return handleBridgeAck(req, res);
    // The feedback handlers are awaited, unlike the older routes, so
    // even a rejection that somehow escapes their own try/catch lands
    // in this router's catch instead of crashing the process.
    if (url.pathname === "/v1/feedback" && req.method === "POST") return await handleFeedbackCreate(req, res);
    if (url.pathname === "/v1/feedback" && req.method === "GET") return await handleFeedbackList(req, res);
    if (url.pathname === "/v1/feedback/ack" && req.method === "POST") return await handleFeedbackAck(req, res);
    if (url.pathname !== "/v1/board") return send(res, 404, { error: "not_found" });

    const ip = clientIp(req);
    if (rateLimited(ip)) return send(res, 429, { error: "rate_limited" });

    const code = req.headers["x-family-code"];
    if (!validCode(code)) return send(res, 401, { error: "bad_code" });
    const key = boardKey(code);

    if (req.method === "GET") {
      const record = await storeGet(key);
      if (!record) return send(res, 404, { error: "no_board_yet" });
      return send(res, 200, {
        version: record.version,
        updatedAt: record.updatedAt,
        doc: record.doc,
      });
    }

    if (req.method === "PUT") {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: "bad_json" });
      }
      if (!body || typeof body.doc !== "object" || body.doc === null)
        return send(res, 400, { error: "bad_doc" });
      const baseVersion = Number.isInteger(body.baseVersion) ? body.baseVersion : -1;
      // Serialized per board: version check + write happen as one step.
      const outcome = await enqueueWrite(key, async () => {
        const current = await storeGet(key);
        const currentVersion = current ? current.version : 0;
        if (baseVersion !== currentVersion)
          return { status: 409, body: { error: "version_conflict", currentVersion } };
        const record = {
          version: currentVersion + 1,
          updatedAt: new Date().toISOString(),
          doc: body.doc,
          _sha: current ? current._sha : undefined,
        };
        await storePut(key, record);
        return { status: 200, body: { version: record.version, updatedAt: record.updatedAt } };
      });
      return send(res, outcome.status, outcome.body);
    }

    return send(res, 405, { error: "method_not_allowed" });
  } catch (err) {
    if (err && (err.message === "too_large" || err.message === "stored_too_large"))
      return send(res, 413, { error: "too_large" });
    console.error(err);
    return send(res, 500, { error: "server_error" });
  }
});

server.listen(PORT, () => console.log(`wright-board-sync listening on ${PORT}`));
