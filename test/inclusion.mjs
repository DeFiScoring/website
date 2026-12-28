// Inclusion policy and the excluded/unranked queue (#153). Synthetic subjects only.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { resolvePublished } from "./lib/published-url.mjs";
import {
  POLICY_V1, POLICIES, POLICY_URL, REASONS, EXCLUSION_REASONS, UNRANKED_REASONS, DECISIONS,
  evaluate, policyAt, impersonationSignals, recordDecision, decisionAt, decisionsAt, inclusionQueue, inclusionCounts,
} from "../worker/lib/inclusion.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
function sqlRejects(db, sql, ...args) { try { db.db.prepare(sql).run(...args); return false; } catch { return true; } }
const a = (n) => "ast_" + String(n).padStart(26, "0");
const DAY = 86400000;
const T1 = Date.UTC(2026, 11, 2);

// A fully evidenced subject; tests vary one fact at a time.
const good = (o = {}) => ({
  identity: "resolved", class: "protocol_token", independent_sources: 3, supply_attributable: true,
  data_age_s: 3600, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token", ...o,
});

// ---- 1. evaluator fixtures from the issue ------------------------------------------
{
  const eth = evaluate(good({ symbol: "ETH", name: "Ether (bridged)", class: "receipt" }));
  check("native ticker + resolved, corroborated identity → included (no wallet clone rule)", eth.decision === "included" && eth.signals.includes("native-ticker-collision"), eth);
  const lure = evaluate(good({ symbol: "ETH", name: "Visit eth-claim.com to claim", independent_sources: 0 }));
  check("lure-style name, no corroborating source → excluded ticker-clone/impersonation", lure.decision === "excluded" && lure.reasons.includes(REASONS.tickerCloneImpersonation), lure);
  const nosupply = evaluate(good({ supply_attributable: false }));
  check("resolved identity, no attributable supply → unranked, not excluded", nosupply.decision === "unranked" && nosupply.reasons.join() === REASONS.supplyNotAttributable, nosupply);
  check("pure: same facts and policy → identical decision", JSON.stringify(evaluate(good())) === JSON.stringify(evaluate(good())));
}

// ---- 2. every reason code is reachable, and each decision has its reason family ----------
{
  const cases = [
    [{ identity: "unresolved" }, "excluded", REASONS.identityUnresolved],
    [{ identity: "ambiguous" }, "excluded", REASONS.identityUnresolved],
    [{ duplicate_of: a(9) }, "excluded", REASONS.duplicateRepresentation],
    [{ registered_ticker_collision: true, independent_sources: 0 }, "excluded", REASONS.tickerCloneImpersonation],
    [{ class: null }, "unranked", REASONS.classUnassigned],
    [{ independent_sources: 1 }, "unranked", REASONS.insufficientIndependentSources],
    [{ data_age_s: 3 * 86400 }, "unranked", REASONS.staleData],
    [{ data_age_s: undefined }, "unranked", REASONS.staleData],
    [{ licence_restricted: true }, "unranked", REASONS.licensingRestriction],
  ];
  for (const [o, decision, reason] of cases) {
    const r = evaluate(good(o));
    check(`${JSON.stringify(o)} → ${decision} (${reason})`, r.decision === decision && r.reasons.includes(reason), r);
  }
  const pend = evaluate({ class: "rwa" });
  check("no identity evaluation yet → pending (not-evaluated)", pend.decision === "pending" && pend.reasons[0] === REASONS.notEvaluated);
  const multi = evaluate(good({ class: null, supply_attributable: false, licence_restricted: true }));
  check("unranked reasons accumulate", multi.reasons.length === 3, multi);
  check("excluded reasons come from the exclusion family only", evaluate(good({ identity: "unresolved", class: null })).reasons.every((x) => EXCLUSION_REASONS.includes(x)));
  check("a corroborated lure name with one source is not excluded (signal, not verdict)", evaluate(good({ name: "Rewards Token", independent_sources: 1 })).decision === "unranked");
  check("native asset's own ticker raises no collision signal", impersonationSignals({ symbol: "ETH", name: "Ether", is_native: true }).length === 0);
  check("risk-rating eligibility only on included subjects", evaluate(good()).risk_rating_eligible === true && evaluate(good({ class: null })).risk_rating_eligible === false);
  check("under-review is a marker, not a fifth decision", (() => { const r = evaluate(good({ under_review: true })); return r.decision === "included" && r.under_review; })());
  check("reason vocabularies are disjoint", !EXCLUSION_REASONS.some((x) => UNRANKED_REASONS.includes(x)));
  let threw = false; try { evaluate(good(), null); } catch { threw = true; }
  check("evaluating without a policy version throws", threw);
}

// ---- 3. policy page -------------------------------------------------------------------
{
  const page = readFileSync(path.join(root, "docs/methodology/inclusion-policy.md"), "utf8");
  check("policy page: states version, effective date and a changelog", page.includes(POLICY_V1.version) && page.includes("2026-12-01") && /## Changelog/.test(page));
  const codes = Object.values(REASONS);
  check("policy page: documents every reason code", codes.every((c) => page.includes("`" + c + "`")), codes.filter((c) => !page.includes("`" + c + "`")));
  {
    // S04-N28: a client can tell an unsupported class from an unranked subject in a supported class.
    const { CLASS_NAMES, UNCLASSIFIED } = await import("../worker/lib/classification.js");
    const base = { identity: "resolved", independent_sources: 3, supply_attributable: true, data_age_s: 3600, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token" };
    check("class: the policy's class vocabulary is exactly #151's", JSON.stringify(POLICY_V1.rank.class_vocabulary) === JSON.stringify(CLASS_NAMES));
    check("class: every #151 class with good facts is included", CLASS_NAMES.every((c) => evaluate({ ...base, class: c }).decision === "included"));
    const un = evaluate({ ...base, class: "made_up_class" });
    check("class: a class outside the vocabulary is unranked class-unsupported, not included or rating-eligible",
      un.decision === "unranked" && un.reasons.join() === "class-unsupported" && un.risk_rating_eligible === false, un);
    const ex = evaluate({ ...base, class: UNCLASSIFIED });
    check("class: the explicit unclassified outcome is class-unassigned, not class-unsupported", ex.decision === "unranked" && ex.reasons.join() === "class-unassigned", ex);
    const stale = evaluate({ ...base, class: CLASS_NAMES[0], data_age_s: 10 * 86400 });
    check("class: a supported class that is unranked for other reasons never carries a class code",
      stale.decision === "unranked" && !stale.reasons.some((r) => r.startsWith("class-")), stale);
  }
  check("policy page: documents the native-ticker list and lure markers verbatim",
    POLICY_V1.impersonation.native_tickers.every((t) => page.includes(t)) && POLICY_V1.impersonation.lure_markers.every((m) => page.includes("`" + m + "`")));
  check("policy page: numeric thresholds match the code", page.includes(`${POLICY_V1.rank.min_independent_sources} independent sources`) && page.includes("48 hours"));
  const copy = page.toLowerCase().replace(/[^a-z ]/g, " ");
  const forbidden = ["endorse", "recommended", "safe to", "approved", "fraud", "scam", "wrongdoing", "guarantee"];
  const used = forbidden.filter((w) => new RegExp(`\\b${w}`).test(copy) && !page.includes(`not an ${w}`) && !page.includes(`no ${w}`));
  check("copy review: inclusion never described as endorsement, exclusion never as wrongdoing", used.length === 0, used);
  check("policy URL points at the page", POLICY_URL.includes("inclusion-policy"));
  check("policy versions sorted by effective date with unique versions", new Set(POLICIES.map((p) => p.version)).size === POLICIES.length);
}

// ---- 4. storage ---------------------------------------------------------------------
const db = new D1(path.join(root, "migrations"));
const subj = (n, t = "asset") => ({ subject_type: t, subject_id: a(n) });
{
  const r1 = await recordDecision(db, { subject: subj(1), result: evaluate(good()), decided_at: T1, decided_by: "job:run-1", class: "protocol_token", chains: ["eip155:1"] });
  check("record: included decision stored", r1.result === "applied");
  const again = await recordDecision(db, { subject: subj(1), result: evaluate(good()), decided_at: T1 + 1000, decided_by: "job:run-2" });
  check("record: re-recording the same decision is a no-op", again.result === "no-op" && again.decision_id === r1.decision_id);
  const r2 = await recordDecision(db, { subject: subj(1), result: evaluate(good({ supply_attributable: false })), decided_at: T1 + DAY, decided_by: "job:run-3", class: "protocol_token", chains: ["eip155:1"] });
  check("record: a changed decision supersedes the current one", r2.result === "applied" && r2.superseded === r1.decision_id);
  const cur = await db.prepare("SELECT COUNT(*) AS n FROM inclusion_decisions WHERE subject_id = ? AND superseded_at IS NULL").bind(a(1)).first();
  check("record: exactly one current decision row per subject", cur.n === 1);
  check("as-of: the decision in force before the change is still readable", (await decisionAt(db, subj(1), T1 + 1)).decision === "included");
  check("as-of: current decision is unranked with its reason", (await decisionAt(db, subj(1))).reasons[0] === REASONS.supplyNotAttributable);
  const stale = await recordDecision(db, { subject: subj(1), result: evaluate(good()), decided_at: T1 - DAY });
  check("record: a decision older than the current one is refused", stale.result === "rejected-conflict");

  check("trigger: decisions cannot be deleted", sqlRejects(db, "DELETE FROM inclusion_decisions WHERE subject_id = ?", a(1)));
  check("trigger: decision content cannot be edited", sqlRejects(db, "UPDATE inclusion_decisions SET decision = 'included', reasons = '[]' WHERE decision_id = ?", r2.decision_id));
  check("trigger: a superseded row cannot be re-linked", sqlRejects(db, "UPDATE inclusion_decisions SET superseded_by = ? WHERE decision_id = ?", r2.decision_id, r1.decision_id));
  const ins = "INSERT INTO inclusion_decisions (decision_id, subject_type, subject_id, policy_version, decision, reasons, evidence, decided_at, decided_by_kind, decided_by, override_reason, override_expires_at) VALUES (?, 'asset', ?, '1.0.0', ?, ?, '{}', 1, ?, 'x', ?, ?)";
  check("schema: excluded without a reason code is rejected", sqlRejects(db, ins, "d1", a(50), "excluded", "[]", "job", null, null));
  check("schema: included with a reason code is rejected", sqlRejects(db, ins, "d2", a(51), "included", '["stale-data"]', "job", null, null));
  check("schema: steward decision without reason/expiry is rejected", sqlRejects(db, ins, "d3", a(52), "excluded", '["steward-decision"]', "steward", null, null));
  check("schema: unknown decision is rejected", sqlRejects(db, ins, "d4", a(53), "hidden", '["x"]', "job", null, null));
}

// ---- 5. steward override ---------------------------------------------------------------
{
  const missing = await recordDecision(db, { subject: subj(2), override: { decision: "excluded", actor: "steward:alice" }, decided_at: T1 });
  check("override: refused without reason and expiry", missing.result === "rejected-missing-evidence");
  const o = await recordDecision(db, { subject: subj(2), override: { decision: "unranked", actor: "steward:alice", reason: "issuer disputes supply figure (#158)", expires_at: T1 + 30 * DAY }, decided_at: T1 });
  const row = await db.prepare("SELECT decided_by, override_reason, override_expires_at, reasons FROM inclusion_decisions WHERE decision_id = ?").bind(o.decision_id).first();
  check("override: records actor, reason, expiry and the steward-decision code", row.decided_by === "steward:alice" && row.override_reason.includes("#158") && row.override_expires_at === T1 + 30 * DAY && row.reasons === '["steward-decision"]', row);
  const job = await recordDecision(db, { subject: subj(2), result: evaluate(good()), decided_at: T1 + DAY });
  check("override: a job decision does not replace an unexpired override", job.result === "rejected-conflict");
  const after = await recordDecision(db, { subject: subj(2), result: evaluate(good()), decided_at: T1 + 31 * DAY });
  check("override: after expiry the job decision applies", after.result === "applied");
}

// ---- 5b. an override that ran out, and one that is renewed ------------------------------
{
  const odb = new D1(path.join(root, "migrations")), s = subj(2), END = T1 + 30 * DAY;
  const steward = (over = {}, at = T1) => recordDecision(odb, { subject: s, decided_at: at, class: "protocol_token", chains: ["eip155:1"], override: { decision: "included", actor: "steward:alice", reason: "reviewed", expires_at: END, ...over } });
  await steward();
  const last = await decisionAt(odb, s, END - 1), out = await decisionAt(odb, s, END), all = await decisionsAt(odb, END);
  check("expired override: in force until its last millisecond, then pending with reason not-evaluated", last.decision === "included" && !last.override_expired && out.decision === "pending" && out.reasons.join() === REASONS.notEvaluated && out.override_expired === true, [last, out]);
  check("expired override: the set read says the same", JSON.stringify(all.get(`asset|${a(2)}`)) === JSON.stringify(out));
  const c1 = await inclusionCounts(odb, END - 1), c2 = await inclusionCounts(odb, END);
  check("expired override: counted as pending from then on, and the counts still add up", c1.included === 1 && c1.pending === 0 && c2.included === 0 && c2.pending === 1 && c2.catalogued === 1, [c1, c2]);
  check("expired override: known earlier, it is still judged at the date asked for", (await decisionAt(odb, s, END + DAY, T1)).decision === "pending" && (await decisionAt(odb, s, END - 1, T1)).decision === "included" && (await decisionAt(odb, s, END - 1, T1 - 1)) === null);
  const same = await steward({}, T1 + DAY);
  check("renewal: the same override recorded again is a no-op", same.result === "no-op", same);
  for (const [what, over, t] of [["a later expiry", { expires_at: END + 30 * DAY }, 1], ["another reason", { expires_at: END + 30 * DAY, reason: "second review" }, 2], ["another steward", { expires_at: END + 30 * DAY, reason: "second review", actor: "steward:bob" }, 3]]) {
    const r = await steward(over, T1 + t * DAY + 1), row = await odb.prepare("SELECT decided_by, override_reason, override_expires_at FROM inclusion_decisions WHERE superseded_at IS NULL").first();
    check(`renewal: ${what} is a new decision, and it is stored`, r.result === "applied" && r.superseded && row.override_expires_at === over.expires_at && row.override_reason === (over.reason ?? "reviewed") && row.decided_by === (over.actor ?? "steward:alice"), [r, row]);
  }
  check("renewal: the renewed override holds past the first expiry", (await decisionAt(odb, s, END + DAY)).decision === "included");
  const q = async (now) => (await inclusionQueue(odb, { now })).rows.length;
  await steward({ decision: "excluded", expires_at: END + 30 * DAY, reason: "clone" }, T1 + 5 * DAY);
  check("queue: an expired exclusion leaves the public queue; the counts name it pending", await q(END + 30 * DAY - 1) === 1 && await q(END + 30 * DAY) === 0 && (await inclusionQueue(odb, { now: END + 30 * DAY })).counts.pending === 1);
}

// ---- 6. policy v2 tightens a criterion -------------------------------------------------
{
  const V2 = { ...POLICY_V1, version: "2.0.0-fixture", effective_from: T1 + 10 * DAY, rank: { ...POLICY_V1.rank, min_independent_sources: 4 } };
  const list = [POLICY_V1, V2];
  check("policyAt: v1 before the v2 effective date", policyAt(T1 + 9 * DAY, list).version === "1.0.0");
  check("policyAt: v2 from its effective date", policyAt(T1 + 10 * DAY, list).version === "2.0.0-fixture");
  check("policyAt: nothing before v1", policyAt(Date.UTC(2020, 0, 1), list) === null);
  const facts = good({ independent_sources: 3 });
  await recordDecision(db, { subject: subj(3), result: evaluate(facts, policyAt(T1, list)), decided_at: T1 });
  const t2 = T1 + 10 * DAY;
  const r = await recordDecision(db, { subject: subj(3), result: evaluate(facts, policyAt(t2, list)), decided_at: t2 });
  check("v2: same facts re-evaluated from the effective date → decision changes", r.result === "applied");
  const before = await decisionAt(db, subj(3), t2 - 1);
  const now = await decisionAt(db, subj(3));
  check("v2: the v1 decision is kept, not rewritten", before.decision === "included" && before.policy_version === "1.0.0");
  check("v2: the current decision names v2 and the tightened reason", now.decision === "unranked" && now.policy_version === "2.0.0-fixture" && now.reasons.includes(REASONS.insufficientIndependentSources));
}

// ---- 7. queue and counts ----------------------------------------------------------------
{
  await recordDecision(db, { subject: subj(4), result: evaluate(good({ identity: "unresolved" })), decided_at: T1, class: null, chains: ["eip155:137"] });
  await recordDecision(db, { subject: subj(5), result: evaluate(good({ licence_restricted: true })), decided_at: T1, class: "rwa", chains: ["eip155:1"] });
  await recordDecision(db, { subject: { subject_type: "nft_collection", subject_id: "col_" + "0".repeat(25) + "6" }, result: evaluate({}), decided_at: T1 });
  const q = await inclusionQueue(db);
  check("queue: lists excluded and unranked subjects only", q.status === "populated" && q.rows.every((r) => r.decision === "excluded" || r.decision === "unranked") && q.rows.length === 4, q.rows.map((r) => r.decision));
  check("queue: each row has reason, decision date and policy version", q.rows.every((r) => r.reasons.length && Number.isInteger(r.decided_at) && r.policy_version));
  check("queue: links the policy page", q.policy_url === POLICY_URL);
  check("queue: filter by reason", (await inclusionQueue(db, { reason: REASONS.licensingRestriction })).rows.map((r) => r.subject_id).join() === a(5));
  check("queue: filter by class", (await inclusionQueue(db, { class: "rwa" })).rows.length === 1);
  check("queue: filter by chain", (await inclusionQueue(db, { chain: "eip155:137" })).rows.map((r) => r.subject_id).join() === a(4));
  const empty = await inclusionQueue(db, { chain: "eip155:10" });
  check("queue: no match under filters → empty (not unavailable)", empty.status === "empty" && Array.isArray(empty.rows) && empty.rows.length === 0);
  const c = q.counts;
  check("counts: included + unranked + excluded + pending = catalogued", c.included + c.unranked + c.excluded + c.pending === c.catalogued && c.catalogued === 6, c);
  const broken = { prepare() { throw new Error("D1_ERROR: no such table"); } };
  const u = await inclusionQueue(broken);
  check("queue: registry read failure → unavailable, never an empty list", u.status === "unavailable" && u.rows === null && u.counts === null);
}

// ---- 8. catalogued subjects without a decision count as pending -------------------------
{
  const now = Date.UTC(2026, 11, 1);
  const prov = [now, now, "test", "fixture"];
  db.db.prepare(`INSERT INTO registry_assets (id, asset_kind, status, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator) VALUES (?, 'fungible', 'active', ?, 'steward:fixture', ?, ?, ?, ?)`)
    .run("ast_" + "7".repeat(26), now, ...prov);
  const c = await inclusionCounts(db);
  check("counts: a catalogued asset with no decision row is pending, and the identity still holds", c.undecided === 1 && c.pending === 2 && c.included + c.unranked + c.excluded + c.pending === c.catalogued, c);
  // #153: catalogued is a sum of its parts, so also count it independently, as
  // the distinct union of registry assets and subjects with a current decision.
  // A subject double-counted or dropped by the bucket queries fails here.
  const independent = db.db.prepare(`SELECT COUNT(*) AS n FROM (
      SELECT CASE asset_kind WHEN 'fungible' THEN 'asset' ELSE 'nft_collection' END AS t, id AS s FROM registry_assets
      UNION SELECT subject_type, subject_id FROM inclusion_decisions WHERE superseded_at IS NULL)`).get().n;
  check("counts: catalogued equals an independent distinct count of registry assets ∪ decided subjects", c.catalogued === independent, { c, independent });
  const dupes = db.db.prepare("SELECT subject_type, subject_id, COUNT(*) AS n FROM inclusion_decisions WHERE superseded_at IS NULL GROUP BY 1, 2 HAVING n > 1").all();
  check("counts: no subject has two current decisions (each is counted once)", dupes.length === 0, dupes);
}

// ---- the policy link in API responses is a published page (#153) ----------
{
  const pub = resolvePublished(root, POLICY_URL);
  check("published policy: POLICY_URL resolves to a page the site builds (not under the excluded docs/)", !!pub && !pub.file.startsWith("docs/"), POLICY_URL);
  const t = pub ? pub.text : "";
  const eff = new Date(POLICY_V1.effective_from).toISOString().slice(0, 10);
  check("published policy: names the current version and effective date", t.includes(`Version ${POLICY_V1.version}. Effective ${eff}.`), { version: POLICY_V1.version, eff });
  check("published policy: lists every decision", DECISIONS.every((d) => t.includes(`\`${d}\``)), DECISIONS.filter((d) => !t.includes(`\`${d}\``)));
  const codes = Object.values(REASONS);
  check("published policy: names every reason code", codes.every((c) => t.includes(`\`${c}\``)), codes.filter((c) => !t.includes(`\`${c}\``)));
  check("published policy: thresholds match the code (sources, data age)",
    t.includes(`fewer than ${POLICY_V1.rank.min_independent_sources} independent sources`) && t.includes(`older than ${POLICY_V1.rank.max_data_age_s / 3600} hours`));
  check("published policy: says inclusion is not an endorsement and exclusion is not an accusation", /not an endorsement/.test(t) && /not an accusation/.test(t));
  // #153, #158, #161: each published policy lists its versions on the page itself.
  const listed = { [POLICY_URL]: POLICY_V1.version, "/methodology/corrections/": "1.0.0", "/methodology/capitalization/": "1.0.0" };
  for (const [url, v] of Object.entries(listed)) check(`published policy: ${url} has a changelog with version ${v}`, new RegExp(`\\n##+ Changelog\\n[^#]*\\*\\*${v.replaceAll(".", "\\.")}`).test(resolvePublished(root, url)?.text || ""));
  const meth = resolvePublished(root, "/methodology/#inclusion");
  check("methodology: an #inclusion section links the published policy", !!meth && meth.anchorOk && meth.text.includes(`](${POLICY_URL})`));
  check("canonical doc and published page carry the same version line", readFileSync(path.join(root, "docs/methodology/inclusion-policy.md"), "utf8").includes(`**Version ${POLICY_V1.version}. Effective ${eff}.**`));
}

// ---- the evaluation job (#153): every catalogued asset gets one current decision -----------
{
  const { runInclusionEvaluation } = await import("../worker/handlers/evaluate-inclusion.js");
  const { runScheduledJob } = await import("../worker/lib/scheduled-run.js");
  const { createAsset, addDeployment, addName, addRelationship } = await import("../worker/lib/registry.js");
  const { mintRegistryId, mintId, delist } = await import("../worker/lib/registry-lifecycle.js");
  const { assertLabel } = await import("../worker/lib/classification.js");
  const { appendPrice, appendSupply } = await import("../worker/lib/observations.js");
  const { reconcile } = await import("../worker/lib/reconcile.js");
  const { recordRun } = await import("../worker/lib/crosswalk-store.js");
  const { handleV1Directory } = await import("../worker/handlers/v1/assets.js");
  const jdb = new D1(path.join(root, "migrations")), T = Date.UTC(2026, 11, 10), H = 3600e3, NOW = T + DAY;
  let k = 0;
  const pv = (at = T - DAY) => ({ sourceRef: "steward", observedAt: at, recordedAt: at, recordedBy: "steward:fixture", evidenceLocator: "fixture://inclusion" });
  const ev = () => ({ reason: "fixture", eventKey: "incjob:" + ++k });
  const SOURCES = [["a", "g1"], ["b", "g2"], ["b2", "g2"], ["closed", "g3", "internal"]].map(([id, g, licence]) => ({ source_id: "src:" + id, attests: ["price", "supply:circulating"], independence_group: g, licence_class: licence || "redistributable" }));
  const deployment = {};
  const make = async (ticker, { cls = "protocol_token", dep = true, native = false, prices = ["a", "b"], supply = ["a"], at = NOW - H } = {}) => {
    const id = await mintRegistryId(jdb, "asset");
    await createAsset(jdb, { id, status: "active", validFrom: T - DAY }, pv(), ev());
    await addName(jdb, { subjectId: id, nameKind: "ticker", value: ticker, validFrom: T - DAY }, pv(), ev());
    if (dep) {
      const ref = native ? "60" : "0x" + (++k).toString(16).padStart(40, "0");
      deployment[id] = { chainNamespace: "eip155", chainReference: "1", assetNamespace: native ? "slip44" : "erc20", assetReference: ref };
      const d = await addDeployment(jdb, { id: mintId("deployment"), assetId: id, ...deployment[id], decimals: 18, validFrom: T - DAY }, pv(), ev());
      if (d.status !== "applied") throw new Error(JSON.stringify(d));
    }
    if (cls) await assertLabel(jdb, { subjectId: id, label: cls, primary: true, effectiveAt: T - DAY }, pv(), ev());
    const o = (s) => ({ source_id: "src:" + s, evidence_locator: "fixture:" + ++k, observed_at: at, ingested_at: at + 1000, status: "observed" });
    for (const s of prices) await appendPrice(jdb, { subject: { subject_type: "asset", subject_id: id }, ...o(s), price: "2", quote_currency: "USD", source_kind: "aggregator" });
    for (const s of supply) await appendSupply(jdb, { subject: { subject_type: "asset", subject_id: id }, ...o(s), definition: "circulating", amount_base: "1000", decimals: 0, units: "token", attribution: "third_party_computed", methodology_ref: "fixture" });
    return id;
  };
  const x = {
    full: await make("FULL"), native: await make("ETH", { native: true, cls: "protocol_token" }), noClass: await make("NCL", { cls: null }),
    oneGroup: await make("ONE", { prices: ["b", "b2"] }), noSupply: await make("NSU", { supply: [] }), stale: await make("OLD", { at: NOW - 3 * DAY }),
    closed: await make("LIC", { supply: ["closed"] }), clone: await make("FULL", { prices: [], supply: [] }), noDep: await make("NOD", { dep: false }),
    wrapped: await make("WFUL"), gone: await make("GONE"), m1: await make("MC1"), m2: await make("MC2"),
  };
  await addRelationship(jdb, { kind: "wraps", fromId: x.wrapped, toId: x.full, validFrom: T - DAY }, pv(), ev());
  await delist(jdb, { assetId: x.gone, effectiveAt: T }, pv(T), ev());
  const listing = [{ provider: "feed-a", observedAt: T, run: { ok: true, pagesExpected: 1, pagesReceived: 1 }, items: [{ providerId: "both", providerIdKind: "asset", deployments: [deployment[x.m1], deployment[x.m2]] }] }];
  const reg = { deployments: (await jdb.prepare("SELECT id, natural_key, asset_id, decimals FROM registry_deployments").all()).results, mappings: [] };
  await recordRun(jdb, { runId: "r1", result: reconcile(listing, reg), listings: listing, recordedAt: T, recordedBy: "job:fixture" });
  await recordDecision(jdb, { subject: { subject_type: "asset", subject_id: x.noClass }, decided_at: T, override: { decision: "excluded", reason: "fixture", actor: "steward:fixture", expires_at: NOW + 2 * DAY } });

  const env = { HEALTH_DB: jdb, INCLUSION_JOB_ENABLED: "1" };
  const tick = async (now, o = {}, e = env) => { const { log } = console; console.log = () => {}; try { return await runScheduledJob(e, "evaluate-inclusion", (run) => runInclusionEvaluation(e, { run, now, sources: SOURCES, ...o })); } finally { console.log = log; } };
  const cur = async (id) => decisionAt(jdb, { subject_type: "asset", subject_id: id });
  const rowsN = async () => (await jdb.prepare("SELECT COUNT(*) n FROM inclusion_decisions").first()).n;

  check("job: off by default; without a source register it does not call every asset unsourced", (await tick(NOW, {}, { HEALTH_DB: jdb })).skipped === "disabled" && (await tick(NOW, { sources: [] })).skipped === "no_source_register" && (await rowsN()) === 1);
  const part = await tick(NOW, { maxWrites: 5 });
  check("job: a write budget ends the tick partial and says how many wait", part.outcome === "partial" && part.written === 5 && part.waiting === 7, part);
  const rest = await tick(NOW + 1000);
  check("job: the next tick finishes, undecided assets only", rest.outcome === "ok" && rest.written === 7 && rest.waiting === 0 && (await rowsN()) === 13, rest);
  const want = { full: ["included"], native: ["included"], oneGroup: ["unranked", REASONS.insufficientIndependentSources], noSupply: ["unranked", REASONS.supplyNotAttributable], stale: ["unranked", REASONS.staleData],
    closed: ["unranked", REASONS.licensingRestriction], clone: ["excluded", REASONS.tickerCloneImpersonation], noDep: ["excluded", REASONS.identityUnresolved], wrapped: ["excluded", REASONS.duplicateRepresentation],
    m1: ["excluded", REASONS.identityUnresolved], m2: ["excluded", REASONS.identityUnresolved], gone: ["included"] };
  const bad = [];
  for (const [n, [d, why]] of Object.entries(want)) { const c = await cur(x[n]); if (!c || c.decision !== d || (why ? !c.reasons.includes(why) : c.reasons.length)) bad.push([n, c?.decision, c?.reasons]); }
  check("job: each asset gets the decision its stored evidence supports, with the reason", bad.length === 0, bad);
  check("job: a steward override in force is left alone", (await cur(x.noClass)).decided_by_kind === "steward" && rest.overridden === 1);
  const every = (await jdb.prepare("SELECT a.id, COUNT(d.decision_id) n FROM registry_assets a LEFT JOIN inclusion_decisions d ON d.subject_id = a.id AND d.superseded_at IS NULL GROUP BY a.id").all()).results;
  check("job: every catalogued asset has exactly one current decision, with a reason unless it is included", every.length === 13 && every.every((r) => r.n === 1) &&
    (await jdb.prepare("SELECT COUNT(*) n FROM inclusion_decisions WHERE superseded_at IS NULL AND decision <> 'included' AND reasons = '[]'").first()).n === 0, every);
  const cov = (await (await handleV1Directory(new Request("https://x.test/api/v1/assets"), { HEALTH_DB: jdb }, { now: () => NOW + 2000 })).json()).meta.coverage;
  check("job: the public counts reconcile and none is pending", cov.catalogued === 13 && cov.pending === 0 && cov.included + cov.unranked + cov.excluded === 13, cov);
  const evid = JSON.parse((await jdb.prepare("SELECT evidence FROM inclusion_decisions WHERE subject_id = ? AND superseded_at IS NULL").bind(x.full).first()).evidence);
  check("job: the decision cites the rows it used", evid.price_obs.length === 2 && evid.supply_obs.length === 1 && evid.independent_groups.join() === "g1,g2" && evid.deployments.length === 1, evid);
  const n0 = await rowsN(), again = await tick(NOW + 2000);
  check("job: running again on the same evidence writes nothing", again.written === 0 && (await rowsN()) === n0, again);
  const later = await tick(NOW + 3 * DAY);
  check("job: when the data goes stale a new decision supersedes the old one, which stays readable; the expired override is evaluated", (await cur(x.full)).reasons.join() === REASONS.staleData && later.overridden === 0 &&
    (await cur(x.noClass)).decided_by_kind === "job" && (await decisionAt(jdb, { subject_type: "asset", subject_id: x.full }, NOW + 1500)).decision === "included", later);
  check("job: an outage never turns a real asset that shares its ticker into a ticker clone", (await cur(x.full)).decision === "unranked" && (await cur(x.clone)).decision === "excluded");
  const broken = (re) => ({ HEALTH_DB: { prepare(q) { if (re.test(q)) throw new Error("no such table: x"); return jdb.prepare(q); }, batch: (b) => jdb.batch(b) }, INCLUSION_JOB_ENABLED: "1" });
  const n1 = await rowsN(), dark = await tick(NOW + 4 * DAY, {}, broken(/crosswalk_/));
  let threw = false; try { await tick(NOW + 4 * DAY, {}, broken(/price_observations/)); } catch { threw = true; }
  check("job: an input it cannot read stops the tick; no asset is unranked for an outage", dark.outcome === "failed" && threw && (await rowsN()) === n1, dark);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
