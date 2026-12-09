#!/usr/bin/env node
// Deterministic synthetic replay datasets (#199).
//
//   node scripts/gen-dataset.mjs              regenerate every scenario into test/datasets/replay/
//   node scripts/gen-dataset.mjs --check      regenerate in memory and fail if any committed byte differs
//   node scripts/gen-dataset.mjs --scenario stale --seed 7 --cohort 100 --out /tmp/x
//
// Output is a pure function of (scenario, seed, cohort, generator version):
// no wall clock, no Math.random, no locale. Same inputs give byte-identical
// files; a different seed gives a different dataset hash.
//
// The synthetic feed hosts end in .invalid (RFC 2606): no request built from
// these datasets can resolve to a real service.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { requestIdentity, identityKey } from "../worker/lib/request-identity.js";

export const GENERATOR = "scripts/gen-dataset.mjs";
export const GENERATOR_VERSION = "1";
export const FORMAT = "replay-dataset/1";
export const DISCLAIMER =
  "Synthetic data: it does not describe any customer wallet, real issuer or asset, or a verified production incident.";

// Fixed synthetic clock. Scenarios state their own times relative to it.
export const AS_OF = "2026-11-30T12:00:00Z";
export const DEFAULT_SEED = 199;
export const DEFAULT_COHORT = 25;

export const FEEDS = Object.freeze({
  feed_a: { host: "feed-a.synthetic.invalid", key: "SYNTHETIC-KEY-A" },
  feed_b: { host: "feed-b.synthetic.invalid", key: null },
});

// ---------- deterministic primitives ----------

/** mulberry32: small, well-known, deterministic 32-bit PRNG. */
export function prng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

/** #149-shaped canonical asset id, derived from seed and index. */
export function subjectId(seed, i) {
  const h = createHash("sha256").update(`synthetic-subject:${seed}:${i}`).digest();
  let out = "";
  for (let k = 0; k < 26; k++) out += CROCKFORD[h[k] % 32];
  return "ast_" + out;
}

/** Decimal string with fixed places, no float formatting surprises. */
function dec(n, places) {
  const scaled = Math.round(n * 10 ** places);
  const neg = scaled < 0;
  const s = String(Math.abs(scaled)).padStart(places + 1, "0");
  return (neg ? "-" : "") + s.slice(0, s.length - places) + (places ? "." + s.slice(s.length - places) : "");
}

function isoMinus(iso, ms) {
  return new Date(Date.parse(iso) - ms).toISOString().replace(".000Z", "Z");
}

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// ---------- request/response builders ----------

function priceRequest(feed, subject) {
  const f = FEEDS[feed];
  const url = `https://${f.host}/v1/price?asset=${subject}${f.key ? `&apikey=${f.key}` : ""}`;
  return { url, method: "GET" };
}

function quote({ subject, price, supply, observedAt, feed }) {
  return {
    asset: subject,
    price_usd: price,
    circulating_supply: supply,
    observed_at: observedAt,
    feed,
  };
}

function entry(feed, subject, response, meta) {
  const req = priceRequest(feed, subject);
  const id = requestIdentity(req);
  return { key: identityKey(id), feed, subject, meta, response };
}

// ---------- scenarios ----------
//
// Each scenario returns { description, entries, expect }. `expect` gives, for
// every subject, the #119 status each feed's answer should be read as and the
// combined cohort status, so consumers assert against the dataset rather than
// against hand-copied numbers.

function baseCohort(seed, cohort) {
  const rnd = prng(seed);
  const subjects = [];
  for (let i = 0; i < cohort; i++) {
    const price = 0.5 + rnd() * 2000;          // USD
    const supply = Math.floor(1e6 + rnd() * 1e10);
    const skewBp = Math.floor(rnd() * 10);       // 0–9 bp between feeds when they agree
    subjects.push({ id: subjectId(seed, i), price, supply, skewBp, pick: rnd() });
  }
  return subjects;
}

function cleanPair(s, observedAt) {
  const a = quote({ subject: s.id, price: dec(s.price, 6), supply: String(s.supply), observedAt, feed: "feed_a" });
  const b = quote({ subject: s.id, price: dec(s.price * (1 + s.skewBp / 10_000), 6), supply: String(s.supply), observedAt, feed: "feed_b" });
  return [a, b];
}

// Subjects affected by a scenario: a deterministic ~30% (at least one).
function affected(subjects) {
  const hit = subjects.filter((s) => s.pick < 0.3);
  return new Set((hit.length ? hit : subjects.slice(0, 1)).map((s) => s.id));
}

export const SCENARIOS = {
  clean: {
    description: "Every subject observed by both feeds, within 10 bp of each other.",
    build(subjects) {
      const entries = [], expect = {};
      for (const s of subjects) {
        const [a, b] = cleanPair(s, isoMinus(AS_OF, 5 * MIN));
        entries.push(entry("feed_a", s.id, { status: 200, body: a }, { observed_at: a.observed_at, ingested_at: AS_OF }));
        entries.push(entry("feed_b", s.id, { status: 200, body: b }, { observed_at: b.observed_at, ingested_at: AS_OF }));
        expect[s.id] = { feed_a: "observed", feed_b: "observed", combined: "observed" };
      }
      return { entries, expect };
    },
  },

  malformed: {
    description: "feed_a answers 200 with a non-JSON body (an HTML error page) for ~30% of subjects; feed_b is clean.",
    build(subjects) {
      const bad = affected(subjects);
      const entries = [], expect = {};
      for (const s of subjects) {
        const [a, b] = cleanPair(s, isoMinus(AS_OF, 5 * MIN));
        const ra = bad.has(s.id)
          ? { status: 200, headers: { "content-type": "text/html" }, body_text: "<html><body>Bad gateway (synthetic)</body></html>" }
          : { status: 200, body: a };
        entries.push(entry("feed_a", s.id, ra, { observed_at: bad.has(s.id) ? null : a.observed_at, ingested_at: AS_OF }));
        entries.push(entry("feed_b", s.id, { status: 200, body: b }, { observed_at: b.observed_at, ingested_at: AS_OF }));
        expect[s.id] = bad.has(s.id)
          ? { feed_a: "unavailable", feed_a_reason: "malformed_body", feed_b: "observed", combined: "partial" }
          : { feed_a: "observed", feed_b: "observed", combined: "observed" };
      }
      return { entries, expect };
    },
  },

  empty: {
    description: "Verified empty: both feeds answer 200 with an explicit empty result for every subject (found: false). A real answer, not a failure.",
    build(subjects) {
      const entries = [], expect = {};
      for (const s of subjects) {
        for (const feed of ["feed_a", "feed_b"]) {
          const body = { asset: s.id, found: false, price_usd: null, circulating_supply: null, observed_at: isoMinus(AS_OF, 5 * MIN), feed };
          entries.push(entry(feed, s.id, { status: 200, body }, { observed_at: body.observed_at, ingested_at: AS_OF }));
        }
        expect[s.id] = { feed_a: "observed_zero", feed_b: "observed_zero", combined: "observed_zero" };
      }
      return { entries, expect };
    },
  },

  stale: {
    description: "~30% of subjects were last observed 3 days before the synthetic clock by both feeds; the rest are 5 minutes old. Staleness is judged by the consumer's freshness budget (#146), not stored.",
    build(subjects) {
      const old = affected(subjects);
      const entries = [], expect = {};
      for (const s of subjects) {
        const at = old.has(s.id) ? isoMinus(AS_OF, 3 * DAY) : isoMinus(AS_OF, 5 * MIN);
        const [a, b] = cleanPair(s, at);
        entries.push(entry("feed_a", s.id, { status: 200, body: a }, { observed_at: at, ingested_at: AS_OF }));
        entries.push(entry("feed_b", s.id, { status: 200, body: b }, { observed_at: at, ingested_at: AS_OF }));
        expect[s.id] = old.has(s.id)
          ? { feed_a: "stale", feed_b: "stale", combined: "stale", age_ms: 3 * DAY, budget_ms_assumed: DAY }
          : { feed_a: "observed", feed_b: "observed", combined: "observed", age_ms: 5 * MIN, budget_ms_assumed: DAY };
      }
      return { entries, expect };
    },
  },

  partial: {
    description: "Both feeds answer 404 for ~30% of subjects, which drop out of the cohort; cohort coverage is partial.",
    build(subjects) {
      const gone = affected(subjects);
      const entries = [], expect = {};
      for (const s of subjects) {
        const [a, b] = cleanPair(s, isoMinus(AS_OF, 5 * MIN));
        if (gone.has(s.id)) {
          entries.push(entry("feed_a", s.id, { status: 404, body: { error: "unknown asset" } }, { observed_at: null, ingested_at: AS_OF }));
          entries.push(entry("feed_b", s.id, { status: 404, body: { error: "unknown asset" } }, { observed_at: null, ingested_at: AS_OF }));
          expect[s.id] = { feed_a: "unavailable", feed_a_reason: "http_404", feed_b: "unavailable", feed_b_reason: "http_404", combined: "unavailable" };
        } else {
          entries.push(entry("feed_a", s.id, { status: 200, body: a }, { observed_at: a.observed_at, ingested_at: AS_OF }));
          entries.push(entry("feed_b", s.id, { status: 200, body: b }, { observed_at: b.observed_at, ingested_at: AS_OF }));
          expect[s.id] = { feed_a: "observed", feed_b: "observed", combined: "observed" };
        }
      }
      return { entries, expect, cohort_status: "partial" };
    },
  },

  conflicting: {
    description: "For ~30% of subjects feed_b's price is 8% above feed_a's (beyond a 2% tolerance); both values are kept.",
    build(subjects) {
      const split = affected(subjects);
      const entries = [], expect = {};
      for (const s of subjects) {
        const at = isoMinus(AS_OF, 5 * MIN);
        const [a, b0] = cleanPair(s, at);
        const b = split.has(s.id) ? { ...b0, price_usd: dec(s.price * 1.08, 6) } : b0;
        entries.push(entry("feed_a", s.id, { status: 200, body: a }, { observed_at: at, ingested_at: AS_OF }));
        entries.push(entry("feed_b", s.id, { status: 200, body: b }, { observed_at: at, ingested_at: AS_OF }));
        expect[s.id] = split.has(s.id)
          ? { feed_a: "observed", feed_b: "observed", combined: "conflicting", divergence_bp: 800, tolerance_bp_assumed: 200 }
          : { feed_a: "observed", feed_b: "observed", combined: "observed" };
      }
      return { entries, expect };
    },
  },

  redacted: {
    description: "feed_a requests carry an API key in the query; entries are keyed with it redacted, and a response echoes a wallet that was pseudonymized at capture. Proves keys never reach a dataset and matching ignores the key value.",
    build(subjects, { seed }) {
      const entries = [], expect = {};
      for (const s of subjects) {
        const [a, b] = cleanPair(s, isoMinus(AS_OF, 5 * MIN));
        const wallet = "0x" + createHash("sha256").update(`synthetic-wallet:${seed}:${s.id}`).digest("hex").slice(0, 40);
        entries.push(entry("feed_a", s.id, { status: 200, body: { ...a, requested_by: wallet } }, { observed_at: a.observed_at, ingested_at: AS_OF, pseudonymized: ["requested_by"] }));
        entries.push(entry("feed_b", s.id, { status: 200, body: b }, { observed_at: b.observed_at, ingested_at: AS_OF }));
        expect[s.id] = { feed_a: "observed", feed_b: "observed", combined: "observed" };
      }
      return { entries, expect };
    },
  },

  timeout: {
    description: "feed_a times out for ~30% of subjects (the replay fetch rejects with a TimeoutError); feed_b is clean.",
    build(subjects) {
      const slow = affected(subjects);
      const entries = [], expect = {};
      for (const s of subjects) {
        const [a, b] = cleanPair(s, isoMinus(AS_OF, 5 * MIN));
        entries.push(entry("feed_a", s.id, slow.has(s.id) ? { fault: "timeout" } : { status: 200, body: a }, { observed_at: slow.has(s.id) ? null : a.observed_at, ingested_at: AS_OF }));
        entries.push(entry("feed_b", s.id, { status: 200, body: b }, { observed_at: b.observed_at, ingested_at: AS_OF }));
        expect[s.id] = slow.has(s.id)
          ? { feed_a: "unavailable", feed_a_reason: "timeout", feed_b: "observed", combined: "partial" }
          : { feed_a: "observed", feed_b: "observed", combined: "observed" };
      }
      return { entries, expect };
    },
  },
};

// ---------- dataset assembly ----------

function sha(text) {
  return "sha256:" + createHash("sha256").update(text).digest("hex");
}

/**
 * Build a scenario in memory. Returns { files: { name: text }, manifest }.
 * Entries are sorted by key so output never depends on insertion order.
 */
export function generateScenario(name, { seed = DEFAULT_SEED, cohort = DEFAULT_COHORT } = {}) {
  const sc = SCENARIOS[name];
  if (!sc) throw new Error(`unknown scenario ${name}; known: ${Object.keys(SCENARIOS).join(", ")}`);
  if (!Number.isInteger(seed) || seed < 0) throw new Error("seed must be a non-negative integer");
  if (!Number.isInteger(cohort) || cohort < 1) throw new Error("cohort must be a positive integer");
  const subjects = baseCohort(seed, cohort);
  const built = sc.build(subjects, { seed });
  const entries = built.entries.slice().sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  // One record per line: compact, and a regenerated dataset diffs by record.
  const head = (o) => JSON.stringify(o).slice(0, -1);
  const responses = head({ format: FORMAT, scenario: name, as_of: AS_OF }) + ',"entries":[\n' +
    entries.map((e) => JSON.stringify(e)).join(",\n") + "\n]}\n";
  const expect = head({ format: FORMAT, scenario: name, as_of: AS_OF, subjects: subjects.map((s) => s.id), cohort_status: built.cohort_status ?? null }) +
    ',"expect":{\n' + subjects.map((s) => JSON.stringify(s.id) + ":" + JSON.stringify(built.expect[s.id])).join(",\n") + "\n}}\n";
  const files = [
    { path: "expect.json", sha256: sha(expect) },
    { path: "responses.json", sha256: sha(responses) },
  ];
  const lines = files.map((f) => `${f.path}\t${f.sha256}`).sort().join("\n");
  const manifest = {
    format: FORMAT,
    id: name,
    version: 1,
    state: "frozen",
    description: sc.description,
    provenance: "synthetic",
    licence_class: "synthetic",
    licence_id: "synthetic-v1",
    disclaimer: DISCLAIMER,
    generator: `${GENERATOR}@${GENERATOR_VERSION}`,
    seed,
    cohort,
    as_of: AS_OF,
    hosts: Object.values(FEEDS).map((f) => f.host),
    files,
    dataset_hash: sha(lines),
  };
  return {
    manifest,
    files: { "manifest.json": JSON.stringify(manifest, null, 2) + "\n", "expect.json": expect, "responses.json": responses },
  };
}

export function writeScenario(dir, built) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(built.files)) fs.writeFileSync(path.join(dir, name), text);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATASET_ROOT = path.join(root, "test/datasets/replay");

/** Compare committed datasets with fresh generator output; returns mismatches. */
export function checkCommitted() {
  const out = [];
  for (const name of Object.keys(SCENARIOS)) {
    const built = generateScenario(name);
    for (const [file, text] of Object.entries(built.files)) {
      const p = path.join(DATASET_ROOT, name, file);
      if (!fs.existsSync(p) || fs.readFileSync(p, "utf8") !== text) out.push(`${name}/${file}`);
    }
  }
  return out;
}

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const bad = checkCommitted();
    if (bad.length) { console.error("datasets differ from generator output:\n  " + bad.join("\n  ")); process.exit(1); }
    console.log(`all ${Object.keys(SCENARIOS).length} committed datasets match the generator`);
  } else if (arg("--scenario")) {
    const name = arg("--scenario");
    const built = generateScenario(name, { seed: Number(arg("--seed", DEFAULT_SEED)), cohort: Number(arg("--cohort", DEFAULT_COHORT)) });
    const out = arg("--out", path.join(DATASET_ROOT, name));
    writeScenario(out, built);
    console.log(`${name}: ${built.manifest.dataset_hash} -> ${out}`);
  } else {
    for (const name of Object.keys(SCENARIOS)) {
      const built = generateScenario(name);
      writeScenario(path.join(DATASET_ROOT, name), built);
      console.log(`${name}: ${built.manifest.dataset_hash}`);
    }
  }
}
