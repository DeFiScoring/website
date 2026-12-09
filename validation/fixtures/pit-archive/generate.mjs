// Synthetic point-in-time archive fixture for #245. SYNTHETIC DATA ONLY:
// the subjects, sources and prices are invented; nothing here describes a
// real asset and no conclusion may be drawn from it.
//
// 30 subjects over 60 days (2026-01-01 .. 2026-03-01) with, as the issue
// asks: one delisting on day 20, one contract migration (day 40, successor
// subject), one price restatement arriving five days late (day 30 value,
// ingested day 35), one provider-outage day (day 45, explicit gap records),
// one duplicate delivery (day 10) and one out-of-order delivery (day 51
// delivered before day 50). One licensed depth source is hash-only.
//
// Usage:
//   node validation/fixtures/pit-archive/generate.mjs            # print stats
//   node validation/fixtures/pit-archive/generate.mjs --example  # rewrite example.jsonl
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, seededRandom, round } from "../../lib/canonical.js";

export const UNIVERSE = "fixture-top30";
export const START = "2026-01-01";
export const DAYS = 60;
export const EVENTS = Object.freeze({
  delistDay: 20, delistIndex: 7,
  migrateDay: 40, migrateIndex: 12,
  restateDay: 30, restateArrivesDay: 35, restateIndex: 3,
  outageDay: 45,
  duplicateDay: 10, duplicateIndex: 5,
  outOfOrderDay: 51,
});
export const SOURCES = Object.freeze({
  src_fixture_prices: "full",
  src_fixture_depth: "hash_only",
});

const B32 = "0123456789abcdefghjkmnpqrstvwxyz";
export function fixtureId(prefix, n) {
  const rnd = seededRandom(0x5eed + n);
  let body = "";
  for (let i = 0; i < 26; i++) body += B32[Math.floor(rnd() * 32)];
  return `${prefix}_${body}`;
}
export function dayDate(day) {
  const t = Date.parse(START + "T00:00:00Z") + (day - 1) * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}
const at = (day, hh = "00", mm = "00") => `${dayDate(day)}T${hh}:${mm}:00.000Z`;

/** Depth bucket: the only feature the hash-only licence lets us keep. */
export function depthBucket(v) {
  return { depth_bucket: v < 1e5 ? "lt_100k" : v < 1e6 ? "100k_1m" : "gte_1m" };
}

/** The delivery stream, in delivery order (deliberately not sorted). */
export function generateDeliveries() {
  const rnd = seededRandom(245);
  const subjects = Array.from({ length: 30 }, (_, i) => fixtureId("ast", i + 1));
  const successor = fixtureId("ast", 31);
  const out = [];

  for (const s of subjects) {
    out.push({ kind: "membership", universe: UNIVERSE, subject_id: s, valid_from: START, valid_to: null, end_reason: null, successor_id: null, evidence: null, ingested_at: at(1) });
  }

  const price = new Map(subjects.map((s, i) => [s, 1 + i * 3.5]));
  price.set(successor, null);
  const live = (s, day) => {
    if (s === subjects[EVENTS.delistIndex - 1]) return day <= EVENTS.delistDay;
    if (s === subjects[EVENTS.migrateIndex - 1]) return day < EVENTS.migrateDay;
    if (s === successor) return day >= EVENTS.migrateDay;
    return true;
  };
  const all = [...subjects, successor];
  let deferred = [];

  for (let day = 1; day <= DAYS; day++) {
    const dayRows = [];
    for (const s of all) {
      if (!live(s, day)) continue;
      // Random walk; the successor continues the migrated subject's price.
      let p = price.get(s);
      if (p === null) p = price.get(subjects[EVENTS.migrateIndex - 1]);
      p = round(p * (1 + (rnd() - 0.5) * 0.08), 6);
      if (s === subjects[EVENTS.delistIndex - 1] && day > 12) p = round(p * 0.7, 6); // collapses before delisting
      price.set(s, p);
      const base = { kind: "observation", subject_id: s, dataset: "price_usd", observed_at: at(day), effective_date: dayDate(day), unit: "USD" };
      if (day === EVENTS.outageDay) {
        dayRows.push({ ...base, source: "src_fixture_prices", value: null, status: "unavailable", reason: "provider_outage", ingested_at: at(day, "00", "05") });
      } else {
        dayRows.push({ ...base, source: "src_fixture_prices", value: p, status: "observed", ingested_at: at(day, "00", "05") });
      }
      if (all.indexOf(s) < 5) {
        const depth = round(5e4 + rnd() * 3e6, 0);
        dayRows.push({ kind: "observation", subject_id: s, source: "src_fixture_depth", dataset: "depth_usd_2pct", observed_at: at(day), effective_date: dayDate(day), unit: "USD", value: depth, status: "observed", ingested_at: at(day, "00", "07") });
      }
    }
    if (day === EVENTS.duplicateDay) {
      const dup = dayRows.find((r) => r.subject_id === subjects[EVENTS.duplicateIndex - 1] && r.dataset === "price_usd");
      dayRows.push({ ...dup, ingested_at: at(day, "06", "00") }); // redelivered six hours later
    }
    if (day === EVENTS.delistDay) {
      out.push({ kind: "membership", universe: UNIVERSE, subject_id: subjects[EVENTS.delistIndex - 1], valid_from: START, valid_to: dayDate(day), end_reason: "delisted", successor_id: null, evidence: "fixture: venue delisting notice", ingested_at: at(day, "12") });
    }
    if (day === EVENTS.migrateDay) {
      out.push({ kind: "membership", universe: UNIVERSE, subject_id: subjects[EVENTS.migrateIndex - 1], valid_from: START, valid_to: dayDate(day), end_reason: "migrated", successor_id: successor, evidence: "fixture: contract migration announcement", ingested_at: at(day, "00", "01") });
      out.push({ kind: "membership", universe: UNIVERSE, subject_id: successor, valid_from: dayDate(day), valid_to: null, end_reason: null, successor_id: null, evidence: "fixture: successor deployment", ingested_at: at(day, "00", "01") });
    }
    if (day === EVENTS.restateArrivesDay) {
      const s = subjects[EVENTS.restateIndex - 1];
      const orig = out.find((r) => r.subject_id === s && r.dataset === "price_usd" && r.effective_date === dayDate(EVENTS.restateDay));
      out.push({ ...orig, value: round(orig.value * 1.25, 6), ingested_at: at(day, "09") });
    }
    if (day === EVENTS.outOfOrderDay - 1) { deferred = dayRows; continue; } // day 50 held back
    out.push(...dayRows.reverse());
    if (day === EVENTS.outOfOrderDay) { out.push(...deferred); deferred = []; } // …and arrives after day 51
  }
  return { subjects, successor, deliveries: out };
}

const here = path.dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { subjects, successor, deliveries } = generateDeliveries();
  if (process.argv.includes("--example")) {
    const pick = new Set([subjects[EVENTS.delistIndex - 1], subjects[EVENTS.restateIndex - 1], subjects[EVENTS.migrateIndex - 1], successor, subjects[0]]);
    const days = new Set([1, 19, 20, 30, 35, 40, 44, 45].map(dayDate));
    const rows = deliveries.filter((r) => pick.has(r.subject_id) && (r.kind === "membership" || days.has(r.effective_date)));
    fs.writeFileSync(path.join(here, "example.jsonl"), rows.map(canonicalJson).join("\n") + "\n");
    console.log(`wrote example.jsonl (${rows.length} deliveries)`);
  } else {
    console.log(JSON.stringify({ subjects: subjects.length + 1, deliveries: deliveries.length }, null, 2));
  }
}
