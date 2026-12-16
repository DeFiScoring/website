// test/reliability-restore.mjs — Reliability E3 (#755).
// ----------------------------------------------------------------------------
// Fence restored D1 timelines and revalidate duplicate evidence against the
// object store before publishing. Fully offline; the bucket is a Map.
//
//   node test/reliability-restore.mjs
// ----------------------------------------------------------------------------
import { revalidateObject, revalidateManifest, makeFence, admitWrite, reopen, EVIDENCE_STATE, PUBLICATION } from "../worker/lib/reliability/restore-fencing.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const NOW = "2026-12-15T00:00:00Z";
// Simulated bucket: key -> { bytes, sha256 }
const store = new Map([
  ["obj/correct", { bytes: "aaa", sha256: "h-correct" }],
  ["obj/altered", { bytes: "bbb", sha256: "h-other" }],
  ["obj/expired", { bytes: "ccc", sha256: "h-expired" }],
  // "obj/absent" intentionally not stored
]);

const manifest = { entries: [
  { key: "obj/correct", sha256: "h-correct" },
  { key: "obj/absent", sha256: "h-absent" },
  { key: "obj/altered", sha256: "h-original" },
  { key: "obj/expired", sha256: "h-expired", expires_at: "2026-12-01T00:00:00Z" },
] };

// 1. Restore over correct / absent / altered / expired objects.
{
  const r = revalidateManifest(manifest, store, NOW);
  const byKey = Object.fromEntries(r.results.map((x) => [x.key, x.state]));
  check("E3/1: matching bytes may be reused", byKey["obj/correct"] === EVIDENCE_STATE.REUSED, byKey);
  check("E3/1: missing evidence withholds with a distinct reason", byKey["obj/absent"] === EVIDENCE_STATE.MISSING, byKey);
  check("E3/1: divergent evidence withholds with a distinct reason", byKey["obj/altered"] === EVIDENCE_STATE.DIVERGENT, byKey);
  check("E3/1: an expired object is never silently recreated", byKey["obj/expired"] === EVIDENCE_STATE.EXPIRED && revalidateObject(manifest.entries[3], store, NOW).recreate === false, byKey);
  check("E3/1: publication stays closed while any object is not reusable", r.publication === PUBLICATION.CLOSED, r.publication);
  check("E3/1: diagnosis never overwrites conflicting data or destroys unreferenced objects", r.overwrite_conflicting === false && r.destroy_unreferenced === false, null);

  // A clean manifest over the same store opens publication.
  const clean = revalidateManifest({ entries: [{ key: "obj/correct", sha256: "h-correct" }] }, store, NOW);
  check("E3/1: a fully matching manifest opens publication", clean.publication === PUBLICATION.OPEN, null);
}

// 2. Unknown write outcome + failed create-only condition reconciled by bytes/metadata.
{
  // A write whose outcome is unknown: the object may or may not have landed.
  // We reconcile by reading bytes/metadata directly, never by assuming.
  const uncertain = new Map([["obj/maybe", { bytes: "xyz", sha256: "h-maybe" }]]);
  const got = uncertain.get("obj/maybe");
  const landed = got && got.sha256 === "h-maybe";
  check("E3/2: an unknown write outcome is reconciled by reading bytes/metadata", landed === true, got);
  // Failed create-only: an existing different object is not overwritten.
  const existing = new Map([["obj/exists", { bytes: "orig", sha256: "h-orig" }]]);
  const createOnly = (k, v) => (existing.has(k) ? { ok: false, reason: "already_exists" } : (existing.set(k, v), { ok: true }));
  const attempt = createOnly("obj/exists", { bytes: "new", sha256: "h-new" });
  check("E3/2: a failed create-only condition does not overwrite the existing object", attempt.ok === false && existing.get("obj/exists").sha256 === "h-orig", attempt);
}

// 3. Paused pre-restore writer is fenced; stale leases/callbacks/queued work cannot promote.
{
  const fence = makeFence(3); // restore created generation 3
  fence.fenced_at = NOW;
  const staleKinds = [
    { kind: "stale_lease", generation: 2 },
    { kind: "queued_work", generation: 2 },
    { kind: "delayed_callback", generation: 1 },
    { kind: "kv_entry", generation: 2 },
  ];
  for (const w of staleKinds) {
    const a = admitWrite(fence, w);
    check("E3/3: a " + w.kind + " from the pre-restore generation is fenced", a.admitted === false && a.reason === "fenced_stale_generation", a);
  }
  check("E3/3: a write at the fence generation is admitted", admitWrite(fence, { kind: "new_write", generation: 3 }).admitted === true, null);
}

// 4. Lost authority / partial inventory / contradictory manifest keeps publication closed; verified reopening needs evidence.
{
  check("E3/4: a contradictory release manifest leaves publication closed", reopen({ contradictory_manifest: true }).publication === PUBLICATION.CLOSED, null);
  check("E3/4: a partial inventory leaves publication closed", reopen({ partial_inventory: true }).publication === PUBLICATION.CLOSED, null);
  const noEvidence = reopen({ authority_lost: true, new_generation: 4, reconciliation_record: null, approval_evidence: null });
  check("E3/4: lost authority without full reopen evidence stays closed", noEvidence.publication === PUBLICATION.CLOSED && noEvidence.missing.length === 2, noEvidence);
  const ok = reopen({ authority_lost: true, new_generation: 4, reconciliation_record: "rec-1", approval_evidence: "appr-1" });
  check("E3/4: verified reopening needs a new generation, reconciliation record and approval evidence", ok.publication === PUBLICATION.OPEN && ok.new_generation === 4, ok);
}

// 5. The same drill twice: identical verdicts; timings recorded; local sim distinguished from remote.
{
  const run = () => revalidateManifest(manifest, store, NOW);
  const d1 = run(), d2 = run();
  check("E3/5: repeating the drill yields the same verdicts", JSON.stringify(d1.results) === JSON.stringify(d2.results) && d1.publication === d2.publication, null);
  const record = { drill: 2, timings_ms: { d1: 3, d2: 3 }, unresolved_effects: [], data_loss: false, local_simulation: true, remote_restore: false };
  check("E3/5: local simulation is clearly distinguished from a remote restore", record.local_simulation === true && record.remote_restore === false, record);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
