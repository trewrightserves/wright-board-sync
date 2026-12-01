// Smoke + behavior tests for wright-board-sync (local file store).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = 18741;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wbsync-"));

const proc = spawn("node", ["server.js"], {
  env: { ...process.env, PORT: String(PORT), DATA_DIR: tmp, GH_TOKEN: "", GH_REPO: "" },
  stdio: "pipe",
});

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
  if (!cond) failures++;
}

async function waitUp() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not come up");
}

async function call(method, code, body) {
  const res = await fetch(`${BASE}/v1/board`, {
    method,
    headers: { "Content-Type": "application/json", "X-Family-Code": code },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

try {
  await waitUp();
  const CODE_A = "apple-river-7392";
  const CODE_B = "banana-hill-1105";

  let r = await call("GET", CODE_A);
  check("GET before create -> 404", r.status === 404);

  r = await call("GET", "short");
  check("short code -> 401", r.status === 401);

  r = await call("PUT", CODE_A, { baseVersion: 0, doc: { people: ["Alex"], coins: 3 } });
  check("first PUT creates v1", r.status === 200 && r.json.version === 1);

  r = await call("GET", CODE_A);
  check("GET returns doc", r.status === 200 && r.json.doc.coins === 3 && r.json.version === 1);

  r = await call("PUT", CODE_A, { baseVersion: 0, doc: { people: ["Alex"], coins: 99 } });
  check("stale PUT -> 409 conflict", r.status === 409 && r.json.currentVersion === 1);

  r = await call("PUT", CODE_A, { baseVersion: 1, doc: { people: ["Alex"], coins: 7 } });
  check("fresh PUT -> v2", r.status === 200 && r.json.version === 2);

  r = await call("GET", CODE_B);
  check("other family cannot see board (404)", r.status === 404);

  r = await call("PUT", CODE_B, { baseVersion: 0, doc: { people: ["Sam"] } });
  check("other family creates own board", r.status === 200);

  r = await call("GET", CODE_A);
  check("family A doc untouched by B", r.json.doc.coins === 7 && Array.isArray(r.json.doc.people) && !r.json.doc.people.includes("Sam"));

  r = await call("GET", "password123");
  check("weak code -> 401", r.status === 401);

  // Two saves racing on the same baseVersion: exactly one may win.
  const race = await Promise.all([
    call("PUT", CODE_A, { baseVersion: 2, doc: { people: ["Alex"], coins: 100 } }),
    call("PUT", CODE_A, { baseVersion: 2, doc: { people: ["Alex"], coins: 200 } }),
  ]);
  const wins = race.filter((x) => x.status === 200).length;
  const conflicts = race.filter((x) => x.status === 409).length;
  check("concurrent saves: one win, one conflict", wins === 1 && conflicts === 1);

  r = await call("GET", CODE_A);
  check("winner persisted at v3", r.json.version === 3 && (r.json.doc.coins === 100 || r.json.doc.coins === 200));

  // On-disk keys are hashes, never the codes themselves.
  const files = fs.readdirSync(tmp).filter((f) => f.endsWith(".json"));
  check("stored under hashed names only", files.length === 2 && files.every((f) => /^[a-f0-9]{64}\.json$/.test(f)));

  // Restart persistence: a fresh process must read what the old one wrote.
  proc.kill();
  await new Promise((r) => setTimeout(r, 300));
  const proc2 = spawn("node", ["server.js"], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: tmp, GH_TOKEN: "", GH_REPO: "" },
    stdio: "pipe",
  });
  try {
    for (let i = 0; i < 50; i++) {
      try {
        const h = await fetch(`${BASE}/health`);
        if (h.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    const after = await call("GET", CODE_A);
    check("board survives server restart", after.status === 200 && after.json.version === 3);
  } finally {
    proc2.kill();
  }
} finally {
  proc.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
