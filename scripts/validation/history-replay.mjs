#!/usr/bin/env node
// Replay the three histories (as operated, as available, restated) over a
// receipts fixture and print the denominators (#746). Offline; reads one file.
//
//   node scripts/validation/history-replay.mjs validation/fixtures/history-selectors/case-0955.json
//   node scripts/validation/history-replay.mjs <fixture> --threshold 96 --json
//
// The decision rule for reversals is a fixture threshold: value < threshold → "alert".
// It is a stand-in for whatever decision the study replays, not a model.
import fs from "node:fs";
import { replay } from "../../validation/lib/history-selectors.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const ti = args.indexOf("--threshold");
const threshold = ti >= 0 ? Number(args[ti + 1]) : 96;
if (!file || !Number.isFinite(threshold)) {
  console.error("usage: history-replay.mjs <fixture.json> [--threshold N] [--json]");
  process.exit(2);
}
const fx = JSON.parse(fs.readFileSync(file, "utf8"));
const out = replay(fx, (r) => (Number(r.value) < threshold ? "alert" : "ok"));
if (args.includes("--json")) { console.log(JSON.stringify(out, null, 1)); process.exit(0); }
for (const [name, h] of Object.entries(out.histories)) {
  console.log(`${name}  ${JSON.stringify(h.at)}  manifest ${h.manifest_hash}`);
  for (const r of h.rows) console.log(`  ${r.subject} ${r.metric} ${r.kind} = ${r.value} ${r.unit} (effective ${r.effective_at}${r.restates ? ", restates " + r.restates : ""})`);
  for (const w of h.withheld) console.log(`  withheld ${w.claim}: ${w.reason} (${w.rule})`);
  for (const x of h.excluded) console.log(`  excluded ${x.id}: ${x.reason}`);
}
console.log("denominators " + JSON.stringify(out.denominators));
for (const r of out.reversals) console.log(`reversal ${r.claim}: as operated ${r.as_operated}, restated ${r.restated}`);
console.log("replay " + out.replay_hash);
