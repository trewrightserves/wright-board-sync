import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Wright Board Sync Service
// One board document per family. The family sync code IS the credential:
// the server only ever stores sha256(code) as the board key, never the code.
// Store: GitHub Contents API (private repo, one JSON file per board) when
// GH_TOKEN is set; otherwise a local data directory (dev / fallback).

const PORT = process.env.PORT || 10000;
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const GH_TOKEN = process.env.GH_TOKEN || "";
const GH_REPO = process.env.GH_REPO || ""; // "owner/repo"
const MAX_BODY = 2 * 1024 * 1024; // 2 MB per board document
const MIN_CODE_LEN = 8;

function boardKey(code) {
  return crypto.createHash("sha256").update(code, "utf8").digest("hex");
}

function validCode(code) {
  return typeof code === "string" && code.length >= MIN_CODE_LEN && code.length <= 128;
}

// ---------- stores ----------
const memCache = new Map(); // key -> {version, updatedAt, doc}

async function ghRequest(method, urlPath, body) {
  const res = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${urlPath}`, {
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
  if (memCache.has(key)) return memCache.get(key);
  let record = null;
  if (GH_TOKEN && GH_REPO) {
    const res = await ghRequest("GET", `boards/${key}.json`);
    if (res.status === 200) {
      const data = await res.json();
      const text = Buffer.from(data.content, "base64").toString("utf8");
      record = JSON.parse(text);
      record._sha = data.sha;
    }
  } else {
    const file = path.join(DATA_DIR, `${key}.json`);
    if (fs.existsSync(file)) record = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  if (record) memCache.set(key, record);
  return record;
}

async function storePut(key, record) {
  memCache.set(key, record);
  const payload = JSON.stringify({
    version: record.version,
    updatedAt: record.updatedAt,
    doc: record.doc,
  });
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
      // Most likely a sha race: drop the cached sha so the next write re-reads.
      delete record._sha;
      const text = await res.text();
      throw new Error(`github put failed ${res.status}: ${text.slice(0, 200)}`);
    }
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, `${key}.json`), payload);
  }
}

// ---------- http ----------
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-Family-Code",
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too_large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Simple per-IP rate limit: 120 requests / minute.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 120;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") return send(res, 204, {});
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/health") return send(res, 200, { ok: true });
    if (url.pathname !== "/v1/board") return send(res, 404, { error: "not_found" });

    const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?";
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
      const current = await storeGet(key);
      const currentVersion = current ? current.version : 0;
      if (baseVersion !== currentVersion)
        return send(res, 409, { error: "version_conflict", currentVersion });
      const record = {
        version: currentVersion + 1,
        updatedAt: new Date().toISOString(),
        doc: body.doc,
        _sha: current ? current._sha : undefined,
      };
      await storePut(key, record);
      return send(res, 200, { version: record.version, updatedAt: record.updatedAt });
    }

    return send(res, 405, { error: "method_not_allowed" });
  } catch (err) {
    if (err && err.message === "too_large") return send(res, 413, { error: "too_large" });
    console.error(err);
    return send(res, 500, { error: "server_error" });
  }
});

server.listen(PORT, () => console.log(`wright-board-sync listening on ${PORT}`));
