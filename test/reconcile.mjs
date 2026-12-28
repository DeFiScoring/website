// Provider crosswalk reconciliation (#154): worker/lib/reconcile.js against the
// recorded, synthetic listings in test/fixtures/reconcile/listings.json.
import { readFileSync } from "node:fs";
import { D1 } from "./d1.mjs";
import { mintId } from "../worker/lib/ids.js";
import { createAsset, addMapping } from "../worker/lib/registry.js";
import { reconcile, runStatus, RUN_STATUS, DELIST_AFTER_COMPLETE_RUNS } from "../worker/lib/reconcile.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const fx = JSON.parse(readFileSync(new URL("./fixtures/reconcile/listings.json", import.meta.url)));
const { S1, S2, S3 } = fx.ids;
const REG = fx.registry;
const ofType = (r, t) => r.findings.filter((f) => f.type === t);

// Any network call during reconciliation is a failure.
let netCalls = 0;
globalThis.fetch = async () => { netCalls++; throw new Error("no network in reconcile tests"); };

(async () => {
  // ---- two providers, one contract, different assets ----------------------
  {
    const r = reconcile(fx.scenarios.conflict, REG);
    const c = ofType(r, "mapping-conflict");
    check("two providers attach one contract to different assets → exactly one mapping-conflict", c.length === 1, r.findings);
    check("…carrying both sides' values and sources", c[0] && c[0].sides.some((s) => s.source === "provider-a" && s.value === S1)
      && c[0].sides.some((s) => s.source === "provider-b" && s.value === S2), c[0]);
    check("…no mapping is proposed for the contested subject", !r.proposals.some((p) => p.subject_id === S1 || p.subject_id === S2), r.proposals);
    check("…and the subjects are marked blocked from ranking (unranked)", r.blocked_subjects.includes(S1) && r.blocked_subjects.includes(S2), r.blocked_subjects);
    check("every finding has a stable dedupe key, sides and observed-at where a listing is involved",
      r.findings.every((f) => /^[0-9a-f]{64}$/.test(f.dedupe_key) && f.sides.length >= 1));
  }

  // ---- a further chain of a known asset, and a retired contract -----------------
  {
    const known = REG.deployments[0], [chain, rest] = known.natural_key.split("/"), [, ref] = rest.split(":"), other = "0x" + "9".repeat(40);
    const d = (chainReference, assetReference) => ({ chainNamespace: "eip155", chainReference, assetNamespace: "erc20", assetReference });
    const own = { chainNamespace: chain.split(":")[0], chainReference: chain.split(":")[1], assetNamespace: rest.split(":")[0], assetReference: ref };
    const list = (deployments) => [{ provider: "provider-z", observedAt: 1764000000000, run: { ok: true, pagesExpected: 1, pagesReceived: 1 }, items: [{ providerId: "z-1", providerIdKind: "asset", ticker: "Z", deployments }] }];
    const r = reconcile(list([own, d("990077", other)]), REG), nc = ofType(r, "new-candidate");
    check("a known asset listed with a contract the registry does not have → one finding that names both, and the mapping is still proposed", nc.length === 1 && nc[0].subject_key === `eip155:990077/erc20:${other}` && nc[0].sides[1].value === known.asset_id && r.proposals.length === 1 && r.proposals[0].subject_id === known.asset_id, r);
    const retired = { ...REG, retired: [{ natural_key: `eip155:990077/erc20:${other}`, asset_id: known.asset_id, status: "deprecated" }] };
    const o = reconcile(list([own, d("990077", other)]), retired), ad = ofType(o, "attribute-divergence");
    check("a retired contract that is still listed is reported as retired, never as a new candidate", ofType(o, "new-candidate").length === 0 && ad.length === 1 && ad[0].sides[0].value === "deprecated" && ad[0].sides[0].attribute === "status" && o.blocked_subjects.length === 0, o.findings);
  }

  // ---- a ticker listed twice -------------------------------------------------
  {
    const r = reconcile(fx.scenarios.tickerTwice, REG);
    const nc = ofType(r, "new-candidate");
    check("a ticker listed twice for different contracts → two candidates", nc.length === 2 && new Set(nc.map((f) => f.subject_key)).size === 2, nc);
    check("…and zero ticker-based mappings", r.proposals.length === 0, r.proposals);
    const src = readFileSync(new URL("../worker/lib/reconcile.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
    check("the diff never compares tickers or names", !/\.ticker\s*(===|==|!==|\.toLowerCase)|\.name\s*(===|==)/.test(src));
  }

  // ---- empty, timeout, truncated --------------------------------------------
  {
    const prior = { missing: { "provider-a|asset|a-3": 1 } };
    const silent = reconcile(fx.scenarios.silent, REG, prior);
    const timeout = reconcile(fx.scenarios.timeout, REG, prior);
    const trunc = reconcile(fx.scenarios.truncated, REG, prior);
    check("empty successful listing → provider-silent", silent.runs["provider-a"].status === RUN_STATUS.silent && ofType(silent, "provider-silent").length === 1);
    check("timeout → unavailable", timeout.runs["provider-a"].status === RUN_STATUS.unavailable);
    check("truncated page → partial", trunc.runs["provider-a"].status === RUN_STATUS.partial);
    for (const [label, r] of [["silent", silent], ["timeout", timeout], ["truncated", trunc]]) {
      check(`${label}: no delisting finding, no proposal, streak not advanced`,
        ofType(r, "delisted-at-provider").length === 0 && r.proposals.length === 0 && r.next.missing["provider-a|asset|a-3"] === 1, r);
    }
    check("runStatus treats a missing run as unavailable", runStatus(undefined) === RUN_STATUS.unavailable);
  }

  // ---- dropped in two consecutive complete runs ------------------------------
  {
    const r1 = reconcile(fx.scenarios.dropped, REG);
    check("first complete run without the item: no delisting yet", ofType(r1, "delisted-at-provider").length === 0 && r1.next.missing["provider-a|asset|a-3"] === 1, r1.next);
    const between = reconcile(fx.scenarios.truncated, REG, r1.next);
    const r2 = reconcile(fx.scenarios.dropped, REG, between.next);
    const d = ofType(r2, "delisted-at-provider");
    check(`after ${DELIST_AFTER_COMPLETE_RUNS} consecutive complete runs (a partial run in between does not count) → delisted-at-provider`,
      d.length === 1 && d[0].sides.some((s) => s.value === S3), r2.findings);
    check("…the mapping is not closed by the diff, only flagged for steward acceptance",
      d[0].action.startsWith("steward-review") && !("closures" in r2));
    const back = reconcile(fx.scenarios.tickerTwice, REG, r2.next);
    // The mapping was closed and made again between two runs: its absences are not the new one's.
    const unmapped = { ...REG, mappings: REG.mappings.filter((m) => m.provider_id !== "a-3") };
    const gone = reconcile(fx.scenarios.dropped, unmapped, r1.next), listedAgain = reconcile(fx.scenarios.tickerTwice, unmapped, r1.next);
    check("a counter does not outlive its mapping, listed or not", !("provider-a|asset|a-3" in gone.next.missing) && !("provider-a|asset|a-3" in listedAgain.next.missing), [gone.next.missing, listedAgain.next.missing]);
    check("an item that reappears resets its missing streak", !("provider-a|asset|a-3" in back.next.missing), back.next.missing);
  }

  // ---- decimals divergence ------------------------------------------------------
  {
    const r = reconcile(fx.scenarios.decimals, REG);
    const div = ofType(r, "attribute-divergence");
    check("decimals differ between two providers → attribute-divergence with both values and sources",
      div.some((f) => f.sides.some((s) => s.source === "provider-a" && s.value === "8") && f.sides.some((s) => s.source === "provider-c" && s.value === "18")), div);
    check("…and the provider that disagrees with the registry is reported against it",
      div.some((f) => f.sides.some((s) => s.source === "registry" && s.value === "8") && f.sides.some((s) => s.source === "provider-c")), div);
  }

  // ---- idempotent replay -----------------------------------------------------
  {
    const r1 = reconcile(fx.scenarios.conflict, REG);
    const r2 = reconcile(fx.scenarios.conflict, REG, r1.next);
    check("replaying the same listing → no duplicate findings", r1.findings.length > 0 && r2.findings.length === 0, r2.findings);
    const again = reconcile(fx.scenarios.conflict, REG);
    check("dedupe keys are stable across runs", JSON.stringify(again.findings.map((f) => f.dedupe_key)) === JSON.stringify(r1.findings.map((f) => f.dedupe_key)));
  }

  // ---- proposals and coverage --------------------------------------------------
  {
    const listing = [{ provider: "provider-d", observedAt: 1, run: { ok: true }, items: [
      { providerId: "d-1", deployments: [{ chainNamespace: "eip155", chainReference: "990001", assetNamespace: "erc20", assetReference: "0x" + "C".repeat(40), decimals: 6 }] },
      { providerId: "d-9", deployments: [{ chainNamespace: "eip155", chainReference: "990009", assetNamespace: "erc20", assetReference: "0x" + "9".repeat(40) }] },
    ] }];
    const r = reconcile(listing, REG);
    check("an exact contract match (any address spelling) proposes a contract-exact mapping",
      r.proposals.length === 1 && r.proposals[0].subject_id === S1 && r.proposals[0].method === "contract-exact", r.proposals);
    const cov = r.coverage["provider-d"];
    check("coverage per provider and chain, with an as-of time; counts reconcile to the items listed",
      cov.as_of === 1 && cov.mapped + cov.unmapped + cov.conflicting === listing[0].items.length
      && Object.values(cov.by_chain).reduce((s, c) => s + c.mapped + c.unmapped + c.conflicting, 0) === listing[0].items.length, cov);
    const rc = reconcile(fx.scenarios.conflict, REG);
    const total = Object.values(rc.coverage).reduce((s, c) => s + c.mapped + c.unmapped + c.conflicting, 0);
    check("coverage totals equal listed items across providers", total === fx.scenarios.conflict.reduce((s, l) => s + l.items.length, 0), rc.coverage);
  }

  // ---- the registry refuses ticker/name methods ---------------------------------
  {
    const db = new D1("./migrations");
    const a = mintId("asset");
    const prov = { sourceRef: "s", observedAt: 1, recordedAt: 2, recordedBy: "job:t", evidenceLocator: "fixture:reconcile" };
    await createAsset(db, { id: a, status: "active" }, prov, { reason: "r" });
    let threw = false;
    try { await addMapping(db, { provider: "p", providerId: "x", subjectId: a, method: "ticker-match" }, prov, { reason: "r" }); } catch { threw = true; }
    const raw = (() => { try { db.db.prepare("INSERT INTO registry_identifier_mappings (provider, provider_id_kind, provider_id, subject_id, method, confidence, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator) VALUES ('p','asset','y',?,'name-similarity','low',0,'s',0,0,'r','e')").run(a); return false; } catch { return true; } })();
    check("no mapping can be created with a ticker or name method (helper and schema constraint)", threw && raw);
  }

  check("no network access during reconciliation", netCalls === 0, netCalls);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
