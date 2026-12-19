// #591: test/fixtures/badge-score-cases.json is true of the real badge route
// and of the release smoke check. Each case stores a synthetic row (or breaks
// the read), asks the real worker for the badge, and runs the real
// scripts/smoke.mjs badge-svg check on that answer. The fixture is the shared
// contract between the worker side (S04) and the smoke side (S02).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { CHECKS } from "../scripts/smoke.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const BASE = "https://defiscoring.com";
const ADDR = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045"; // the smoke check's fixed address, lower-cased as stored
const STATUS_HEADER = "x-defiscoring-data-status";
const { cases } = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/badge-score-cases.json"), "utf8"));
const badgeCheck = CHECKS.find((c) => c.name === "badge-svg");
check("the smoke script still has a badge-svg check", !!badgeCheck);

function envFor(c) {
  const db = new D1(path.join(root, "migrations"));
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), ALLOWED_ORIGINS: BASE };
  return { env, db };
}
function breakRead(db, how) {
  return {
    prepare(sql) {
      if (!/FROM health_scores/i.test(sql)) return db.prepare(sql);
      if (how === "throws") throw new Error("synthetic D1 read failure");
      return { bind: () => ({ first: async () => { throw new Error("synthetic D1 rejection"); } }) };
    },
    batch: (s) => db.batch(s), exec: (s) => db.exec(s),
  };
}

for (const c of cases) {
  const { env, db } = envFor(c);
  if (c.stored !== null) {
    await db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
      .bind(ADDR, c.stored, c.source_json ?? JSON.stringify({ model: "2026.12", coverage: 1 }), 1797000000000).run();
  }
  if (c.read === "throws" || c.read === "rejects") env.HEALTH_DB = breakRead(db, c.read);
  if (c.read === "unbound") delete env.HEALTH_DB;
  const fetchBadge = async () => {
    const res = await worker.fetch(new Request(`${BASE}/badge/${ADDR}.svg`), env, { waitUntil() {} });
    return { res, body: await res.text() };
  };
  const r = await fetchBadge();
  const label = (r.body.match(/aria-label="([^"]*)"/) || [])[1];
  const cache = r.res.headers.get("cache-control");
  const marker = r.res.headers.get(STATUS_HEADER);
  const labelOk = c.label ? label === c.label : (label || "").toLowerCase().includes(c.label_contains);
  check(`${c.id}: the worker answers HTTP 200 with the fixture's label, cache and status marker`,
    r.res.status === 200 && labelOk && cache === c.cache && marker === c.marker, { status: r.res.status, label, cache, marker });
  for (const route of [`/card/${ADDR}.svg`, `/share/${ADDR}`]) {
    const res = await worker.fetch(new Request(BASE + route), env, { waitUntil() {} });
    const body = await res.text();
    const unavailable = c.marker === "unavailable";
    check(`${c.id}: ${route.split('/')[1]} agrees on availability and never caches an invalid/failed read`,
      res.status === 200 && (unavailable
        ? res.headers.get("cache-control") === "no-store" && res.headers.get(STATUS_HEADER) === "unavailable" &&
          !/not scored|has not been scored yet/i.test(body) && !body.includes(`credit score ${c.stored}`)
        : res.headers.get(STATUS_HEADER) === null && res.headers.get("cache-control").includes("public")), body.slice(0, 200));
  }
  let verdict;
  try { await badgeCheck.run({ get: fetchBadge, settle: 0, wait: async () => {} }); verdict = "pass"; } catch { verdict = "fail"; }
  check(`${c.id}: the smoke check's verdict is ${c.smoke}`, verdict === c.smoke, verdict);
  if (c.read !== "ok") {
    env.HEALTH_DB = db;
    for (const route of [`/badge/${ADDR}.svg`, `/card/${ADDR}.svg`, `/share/${ADDR}`]) {
      const res = await worker.fetch(new Request(BASE + route), env, { waitUntil() {} });
      const body = await res.text();
      check(`${c.id}: ${route.split('/')[1]} recovers immediately to 712 with normal caching`,
        res.status === 200 && body.includes("712") && !body.includes("unavailable") && res.headers.get("cache-control").includes("max-age=300"));
    }
  }
}
check("the fixture covers every #591 table row (no row, 712, 851, 299, 7120, -712, 850.5, 712.9, 0.712, throws, rejects, unbound)",
  ["no_row", "in_scale_712", "above_851", "below_299", "large_7120", "negative_712", "fraction_850_5", "fraction_712_9", "fraction_0_712", "read_throws", "read_rejects", "binding_absent"]
    .every((id) => cases.some((c) => c.id === id)));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
