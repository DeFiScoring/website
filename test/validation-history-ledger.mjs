// #252 change log ("what changed and why"), pinned permalinks and tombstones.
// Pure and offline; SYNTHETIC DATA ONLY.
import { buildChangeLog, diffManifests, pin, parseHref, createLedger, recordId } from "../validation/lib/history-ledger.js";
import { contentHash } from "../validation/lib/canonical.js";
import { PERIODS, COVERAGE, REVISIONS } from "../validation/fixtures/history/records.mjs";
import { MANIFESTS, WHY, PUBLISHED_AT } from "../validation/fixtures/history/ledger.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}
const lending = PERIODS.filter((p) => p.class === "lending");

// ── change log ──
{
  const log = buildChangeLog(lending, MANIFESTS, WHY);
  check("change log: one entry per transition, including the rollback and the reinstatement", log.ok && log.entries.map((e) => e.transition).join(",") === "1→2,2→1,1→3", log);
  const e12 = log.entries[0];
  check("change log: 'what changed' is computed from manifests (ladder step added), not typed",
    e12.changes.length === 1 && e12.changes[0].path === "liquidity.ladder" && e12.changes[0].change === "changed" && e12.changes[0].after.length === 4, e12.changes);
  const e13 = log.entries[2];
  check("change log: added optional dimension and replaced source are both listed, with sections",
    JSON.stringify(e13.sections) === '["dimensions","sources"]' && e13.changes.some((c) => c.path === "dimensions.optional"), e13);
  check("change log: manifest hashes before/after are pinned per entry",
    e12.manifest_hash_before === contentHash(MANIFESTS["1"]) && e12.manifest_hash_after === contentHash(MANIFESTS["2"]));
  check("change log: hash is stable across runs", buildChangeLog(lending, MANIFESTS, WHY).change_log_hash === log.change_log_hash);

  const noWhy = buildChangeLog(lending, MANIFESTS, { ...WHY, "1→3": undefined });
  check("change log: a transition without 'why' is refused", noWhy.failures.some((f) => f.kind === "why_missing" && f.transition === "1→3"), noWhy.failures);
  const partial = buildChangeLog(lending, MANIFESTS, { ...WHY, "1→3": "Dimensions: dependencies added as optional." });
  check("change log: a 'why' that leaves a changed section unexplained is refused (sources)",
    partial.failures.some((f) => f.kind === "section_unexplained" && f.section === "sources"), partial.failures);
  const hype = buildChangeLog(lending, MANIFESTS, { ...WHY, "1→2": "Liquidity now predicts failures with 95% accuracy." });
  check("change log: 'why' copy is linted (prediction / accuracy claims)", hype.failures.some((f) => f.kind === "why_copy"), hype.failures);
  const same = buildChangeLog(lending, { ...MANIFESTS, "3": MANIFESTS["1"] }, { ...WHY, "1→3": "Republished." });
  check("change log: an empty diff must say 'no substantive change'", same.failures.some((f) => f.kind === "empty_diff_unexplained"), same.failures);
  const missing = buildChangeLog(lending, { "1": MANIFESTS["1"], "2": MANIFESTS["2"] }, WHY);
  check("change log: a version without a manifest is reported, not skipped silently", missing.failures.some((f) => f.kind === "manifest_missing" && f.transition === "1→3"));
  check("diff: key order and array identity are canonical", diffManifests({ a: { x: 1, y: [1, 2] } }, { a: { y: [1, 2], x: 1 } }).length === 0);
}

// ── permalinks ──
{
  const L = createLedger();
  const period = lending[3];
  const p1 = L.publish("model_period", period, PUBLISHED_AT);
  check("permalink: pin = kind + stable id + content hash", p1.ok && p1.pin.id === recordId("model_period", period) && p1.pin.href.endsWith("@" + contentHash(period).slice(7, 19)), p1);
  check("permalink: href round-trips through parseHref", JSON.stringify(parseHref(p1.pin.href)) === JSON.stringify({ kind: "model_period", id: p1.pin.id, hash12: p1.pin.hash.slice(7, 19) }));
  check("permalink: redelivering identical content is a no-op", L.publish("model_period", { ...period }, PUBLISHED_AT).duplicate === true);

  const edited = { ...period, summary: period.summary + " Wording clarified." };
  const p2 = L.publish("model_period", edited, "2026-03-05T00:00:00.000Z");
  const old = L.resolve(p1.pin.href), cur = L.resolve(p2.pin.href);
  check("permalink: an old pin still shows the content it named, and points at the newer version",
    old.status === "found" && old.record.summary === period.summary && old.superseded_by === p2.pin.href, old);
  check("permalink: the newest pin has no superseded_by", cur.status === "found" && cur.superseded_by === null);
  const forged = p1.pin.href.replace(/@[0-9a-f]{12}$/, "@" + "0".repeat(12));
  check("permalink: an unknown hash is hash_mismatch, never silently the latest", L.resolve(forged).status === "hash_mismatch");
  check("permalink: unknown id is not_found; malformed href is bad_permalink",
    L.resolve("/history/model_period/nope@" + "a".repeat(12)).status === "not_found" && L.resolve("/history/x").status === "bad_permalink");
  check("permalink: out-of-order publication is refused", L.publish("model_period", { ...period, summary: "older" }, "2026-03-01T00:00:00.000Z").reason === "out_of_order");
  check("permalink: every record kind pins (coverage row, revision, change entry)",
    [["coverage_row", COVERAGE[0]], ["revision", REVISIONS[0]], ["change_entry", buildChangeLog(lending, MANIFESTS, WHY).entries[1]]].every(([k, r]) => L.publish(k, r, "2026-03-06T00:00:00.000Z").ok));
}

// ── tombstones ──
{
  const L = createLedger();
  const row = COVERAGE[0];
  const p = L.publish("coverage_row", row, PUBLISHED_AT).pin;
  const fixed = { ...row, cohort: row.cohort + "-corrected" };
  const q = L.publish("coverage_row", fixed, "2026-03-03T00:00:00.000Z").pin;
  check("tombstone: superseded_by_correction requires replaced_by",
    L.tombstone("coverage_row", p.id, { at: "2026-03-03T00:00:00.000Z", reason: "superseded_by_correction", explanation: "Counted twice." }).reason === "replaced_by_required");
  check("tombstone: explanation is required and linted",
    L.tombstone("coverage_row", p.id, { at: "2026-03-03T00:00:00.000Z", reason: "published_in_error", explanation: "" }).reason === "explanation_required");
  const t = L.tombstone("coverage_row", p.id, { at: "2026-03-03T00:00:00.000Z", reason: "superseded_by_correction", explanation: "Row counted one subject twice; corrected row published.", replaced_by: q.href });
  const r = L.resolve(p.href);
  check("tombstone: the old permalink resolves to the tombstone (not 404, not the replacement's content)",
    t.ok && r.status === "tombstoned" && r.tombstone.replaced_by === q.href && r.record.cohort === row.cohort, r);
  check("tombstone: it keeps every hash published under the id", r.tombstone.hashes.length === 1 && r.tombstone.last_hash === p.hash);
  check("tombstone: final — the id cannot be republished", L.publish("coverage_row", { ...row, eligible: 999 }, "2026-03-04T00:00:00.000Z").reason === "tombstoned");
  check("tombstone: the replacement resolves normally", L.resolve(q.href).status === "found");

  const L2 = createLedger();
  const rv = L2.publish("revision", REVISIONS[0], PUBLISHED_AT).pin;
  L2.tombstone("revision", rv.id, { at: "2026-03-05T00:00:00.000Z", reason: "licence_withdrawn", explanation: "Source licence withdrawn; content hash kept for audit." });
  const r2 = L2.resolve(rv.href);
  check("tombstone: licence_withdrawn hides content but keeps the hash", r2.status === "tombstoned" && r2.record === null && r2.tombstone.last_hash === rv.hash, r2);
  const L3 = createLedger();
  const hp = L3.publish("revision", REVISIONS[0], PUBLISHED_AT).pin;
  L3.tombstone("revision", hp.id, { at: "2026-03-05T00:00:00.000Z", reason: "subject_removed", explanation: "Subject removed from the universe.", storage_class: "hash_only" });
  check("tombstone: hash_only storage never shows content", L3.resolve(hp.href).record === null);
  const e1 = L.export(), e2 = L.export();
  check("ledger: export is canonical and hashed (tombstones included)", e1.ledger_hash === e2.ledger_hash && e1.rows.some((x) => x.tombstone));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
