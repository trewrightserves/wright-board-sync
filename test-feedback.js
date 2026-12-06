// Behavior tests for the /v1/feedback routes in wright-board-sync.
// Same approach as test.js: spawn the real server against a throwaway
// local data directory (no GitHub token, so the local store is used)
// and drive it over HTTP. Two server instances are used: one with a
// bridge key configured, one without, because the 503 behavior can
// only be seen while the key is unset.
// Run: node test-feedback.js
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ORIGIN = "https://dev.mothering.app";
const BRIDGE_KEY = "test-bridge-key";
// A 1x1 jpeg as raw bytes would need a real encoder; the service only
// checks the data URL shape, so the stored file just has to round-trip
// byte for byte. These bytes stand in for the decoded image.
const SHOT_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const SHOT_DATA_URL = "data:image/jpeg;base64," + SHOT_BYTES.toString("base64");

let failures = 0;
// Record one named result; any FAIL flips the final exit code.
function check(name, cond) {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
  if (!cond) failures++;
}

// Start one server process on the given port with the given extra env.
function startServer(port, dataDir, extraEnv) {
  return spawn("node", ["server.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      GH_TOKEN: "",
      GH_REPO: "",
      ...extraEnv,
    },
    stdio: "pipe",
  });
}

// Poll /health until the server answers or the tries run out.
async function waitUp(base) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not come up");
}

// One JSON call against a feedback route; headers are passed through
// verbatim so tests can control Origin, Referer, and the bridge key.
async function call(base, method, route, body, headers) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { "Content-Type": "application/json", ...(headers || {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json, headers: res.headers };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wbfeedback-"));
const PORT = 18742;
const BASE = `http://127.0.0.1:${PORT}`;
const proc = startServer(PORT, tmp, { BRIDGE_KEY });

try {
  await waitUp(BASE);

  // Happy path: a filing with a screenshot is accepted, and the CORS
  // header names the dev origin exactly.
  let r = await call(BASE, "POST", "/v1/feedback", {
    note: "The verse card overlaps the grid on my tablet.",
    page: "/app",
    theme: "light",
    viewport: { width: 1180, height: 820 },
    screenshot: SHOT_DATA_URL,
  }, { Origin: ORIGIN });
  check("filing with screenshot -> 201", r.status === 201 && r.json.ok === true && typeof r.json.id === "string");
  check("201 carries dev-site CORS origin", r.headers.get("access-control-allow-origin") === ORIGIN);
  const id = r.json.id;

  // The metadata and the screenshot are separate files on disk, and
  // the screenshot bytes round-trip unchanged.
  const metaFile = path.join(tmp, "feedback", `${id}.json`);
  const shotFile = path.join(tmp, "feedback", `${id}.jpg`);
  check("metadata file stored", fs.existsSync(metaFile));
  check("screenshot stored as separate .jpg", fs.existsSync(shotFile));
  check("screenshot bytes round-trip", fs.existsSync(shotFile) && fs.readFileSync(shotFile).equals(SHOT_BYTES));
  const stored = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  check("stored filing fields", stored.note.includes("verse card") && stored.page === "/app" && stored.theme === "light" && stored.viewport.width === 1180 && stored.screenshot === `feedback/${id}.jpg` && stored.processed === false);

  // A filing without a screenshot is fine too.
  r = await call(BASE, "POST", "/v1/feedback", { note: "Second note, no shot." }, { Origin: ORIGIN });
  check("filing without screenshot -> 201", r.status === 201);
  const id2 = r.json.id;
  check("no .jpg for shotless filing", !fs.existsSync(path.join(tmp, "feedback", `${id2}.jpg`)));

  // A Referer from the dev site (with a path) is accepted when Origin
  // is absent, mirroring how some browsers file the request.
  r = await call(BASE, "POST", "/v1/feedback", { note: "Referer filing." }, { Referer: `${ORIGIN}/app/board` });
  check("dev-site Referer with path -> 201", r.status === 201);

  // Wrong or missing origin is a 403 and stores nothing.
  const before = fs.readdirSync(path.join(tmp, "feedback")).length;
  r = await call(BASE, "POST", "/v1/feedback", { note: "Evil note." }, { Origin: "https://evil.example.com" });
  check("wrong origin -> 403", r.status === 403 && r.json.error === "bad_origin");
  check("403 carries no dev-site CORS origin", r.headers.get("access-control-allow-origin") !== ORIGIN);
  r = await call(BASE, "POST", "/v1/feedback", { note: "No origin at all." });
  check("missing origin and referer -> 403", r.status === 403);
  r = await call(BASE, "POST", "/v1/feedback", { note: "Lookalike host." }, { Origin: "https://dev.mothering.app.evil.com" });
  check("lookalike origin -> 403", r.status === 403);
  const after = fs.readdirSync(path.join(tmp, "feedback")).length;
  check("rejected filings stored nothing", before === after);

  // Missing or empty note is a 400.
  r = await call(BASE, "POST", "/v1/feedback", { page: "/app" }, { Origin: ORIGIN });
  check("missing note -> 400", r.status === 400 && r.json.error === "missing_note");
  r = await call(BASE, "POST", "/v1/feedback", { note: "   " }, { Origin: ORIGIN });
  check("blank note -> 400", r.status === 400);

  // A screenshot that is not a jpeg data URL is a 400.
  r = await call(BASE, "POST", "/v1/feedback", { note: "png shot", screenshot: "data:image/png;base64,iVBORw0KGgo=" }, { Origin: ORIGIN });
  check("png screenshot -> 400", r.status === 400 && r.json.error === "bad_screenshot");
  r = await call(BASE, "POST", "/v1/feedback", { note: "raw b64", screenshot: SHOT_BYTES.toString("base64") }, { Origin: ORIGIN });
  check("screenshot without data URL prefix -> 400", r.status === 400);

  // A body over the 2 MB cap is a 413, sent as one raw oversize body.
  const bigBody = JSON.stringify({ note: "x".repeat(2 * 1024 * 1024) });
  r = await call(BASE, "POST", "/v1/feedback", bigBody, { Origin: ORIGIN });
  check("body over 2 MB -> 413", r.status === 413 && r.json.error === "too_large");

  // Preflight from the dev origin is answered with that origin only.
  const pre = await fetch(`${BASE}/v1/feedback`, {
    method: "OPTIONS",
    headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST" },
  });
  check("preflight from dev origin -> 204 + origin", pre.status === 204 && pre.headers.get("access-control-allow-origin") === ORIGIN);
  const preBad = await fetch(`${BASE}/v1/feedback`, {
    method: "OPTIONS",
    headers: { Origin: "https://evil.example.com", "Access-Control-Request-Method": "POST" },
  });
  check("preflight from other origin gets no allow-origin", preBad.headers.get("access-control-allow-origin") !== ORIGIN);

  // List requires the bridge key: no key and wrong key are both 401,
  // matching the bridge routes.
  r = await call(BASE, "GET", "/v1/feedback");
  check("list without key -> 401", r.status === 401 && r.json.error === "bad_bridge_key");
  r = await call(BASE, "GET", "/v1/feedback", undefined, { "X-Bridge-Key": "wrong-key" });
  check("list with wrong key -> 401", r.status === 401);
  r = await call(BASE, "GET", "/v1/feedback", undefined, { "X-Bridge-Key": BRIDGE_KEY });
  check("list with key -> 200 with filings", r.status === 200 && r.json.ok === true && Array.isArray(r.json.feedback) && r.json.feedback.some((f) => f.id === id) && r.json.feedback.some((f) => f.id === id2));

  // Ack requires the key too, and a bad id is a 400 like the bridge.
  r = await call(BASE, "POST", "/v1/feedback/ack", { id });
  check("ack without key -> 401", r.status === 401);
  r = await call(BASE, "POST", "/v1/feedback/ack", { id: "../escape" }, { "X-Bridge-Key": BRIDGE_KEY });
  check("ack with path-like id -> 400", r.status === 400 && r.json.error === "bad_id");
  r = await call(BASE, "POST", "/v1/feedback/ack", { id: "9999999999-deadbeef" }, { "X-Bridge-Key": BRIDGE_KEY });
  check("ack of unknown filing -> 404", r.status === 404);

  // Acking marks the filing processed, drops it from the list, and
  // leaves the screenshot file untouched.
  r = await call(BASE, "POST", "/v1/feedback/ack", { id }, { "X-Bridge-Key": BRIDGE_KEY });
  check("ack with key -> 200", r.status === 200 && r.json.ok === true);
  const acked = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  check("ack marks processed with timestamp", acked.processed === true && typeof acked.processedAt === "string");
  check("screenshot remains after ack", fs.existsSync(shotFile) && fs.readFileSync(shotFile).equals(SHOT_BYTES));
  r = await call(BASE, "GET", "/v1/feedback", undefined, { "X-Bridge-Key": BRIDGE_KEY });
  check("acked filing leaves the list", r.status === 200 && !r.json.feedback.some((f) => f.id === id) && r.json.feedback.some((f) => f.id === id2));

  // Rate limit: 10 filings per 10 minutes per IP. The counter runs
  // right after the origin check, so every origin-passing POST above
  // counted, including the ones that then failed validation: 3 landed
  // filings plus missing note, blank note, two bad screenshots, and
  // the oversize body make 8 counted attempts. Two more reach the cap
  // exactly, and the one after that is a 429.
  let lastStatus = 0;
  for (let i = 0; i < 2; i++) {
    const rr = await call(BASE, "POST", "/v1/feedback", { note: `Filler filing ${i}.` }, { Origin: ORIGIN });
    lastStatus = rr.status;
  }
  check("filings up to the cap still land", lastStatus === 201);
  r = await call(BASE, "POST", "/v1/feedback", { note: "One too many." }, { Origin: ORIGIN });
  check("filing past the cap -> 429", r.status === 429 && r.json.error === "rate_limited");
} finally {
  proc.kill();
}

// Second instance with no bridge key configured: the operator routes
// answer 503 bridge_not_configured, exactly like the bridge routes,
// while the public POST still works.
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "wbfeedback-nokey-"));
const PORT2 = 18743;
const BASE2 = `http://127.0.0.1:${PORT2}`;
const proc2 = startServer(PORT2, tmp2, { BRIDGE_KEY: "" });
try {
  await waitUp(BASE2);
  let r = await call(BASE2, "GET", "/v1/feedback", undefined, { "X-Bridge-Key": BRIDGE_KEY });
  check("list with key unset on server -> 503", r.status === 503 && r.json.error === "bridge_not_configured");
  r = await call(BASE2, "POST", "/v1/feedback/ack", { id: "9999999999-deadbeef" }, { "X-Bridge-Key": BRIDGE_KEY });
  check("ack with key unset on server -> 503", r.status === 503 && r.json.error === "bridge_not_configured");
  r = await call(BASE2, "POST", "/v1/feedback", { note: "Public filing still works." }, { Origin: ORIGIN });
  check("public POST unaffected by unset key -> 201", r.status === 201);
} finally {
  proc2.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmp2, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL FEEDBACK TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
