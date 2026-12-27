// Lending deployment and redemption-route admission (#747, evidence G4). Offline, synthetic.
// Fixture: test/fixtures/admission/packets.json; proposed table: proposed-economic-coverage.sql.
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/economic-admission.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import * as A from "../worker/lib/economic-admission.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/admission/packets.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const [borrowRec, redeemRec, reinstatedRec] = fx.records;
const KEY = ["chain_id", "deployment", "implementation_hash", "config_hash", "asset", "route", "holder_class", "purpose"];
const q = (rec, over = {}) => ({ ...Object.fromEntries(KEY.map((k) => [k, rec[k]])), ...over });
const ctx = (at, over = {}) => ({ at, upgrades: fx.upgrades, endpoint: "ok", model: { id: "m1", approved: true }, allowSynthetic: true, ...over });

// ── positive cases reconcile in native units ──
{
  const b = fx.packets.borrow, r = fx.packets.redeem;
  const col = A.reconcileLedger(b.collateral), debt = A.reconcileLedger(b.debt);
  check("borrow: collateral 10 + 2 − 1 = 11 WETH reconciles with a receipt per movement", col.ok && col.computed_closing === "11", col);
  check("borrow: debt 5000 + 1000 + 12.345678 accrued − 2000 repaid = 4012.345678 USDC reconciles", debt.ok && debt.computed_closing === "4012.345678", debt);
  check("redeem: share ledger 1000 → 0 and cash ledger 0 → 995 both reconcile", A.reconcileLedger(r.shares).ok && A.reconcileLedger(r.cash).ok);
  check("redeem: eligibility, claim, request, entitlement, transfer and settled receipt are distinct and reconcile (1000 − fee 5 = 995)",
    A.reconcileRedemption(r.stages).state === "settled" && A.REDEMPTION_STAGES.every((s) => s in r.stages || s === "claim"));
  const off = clone(b.debt); off.closing = "4012.345677";
  check("a ledger off by one native unit (0.000001 USDC) fails with the difference", !A.reconcileLedger(off).ok && A.reconcileLedger(off).difference === "-0.000001");
  const withFee = { ...clone(r.cash), opening: "0", movements: [{ id: "c1", kind: "in", amount: "995.004", receipt: "x" }], fees: ["0.004"], rounding: "0", closing: "995" };
  check("fees are accounted for: 995.004 in − 0.004 fee = 995", A.reconcileLedger(withFee).ok);
  const rnd = { ...clone(r.cash), rounding: "0.0000001", closing: "995.0000001" };
  check("rounding finer than the unit's decimals is refused", A.reconcileLedger(rnd).problems.some((p) => /rounding below/.test(p)));
  check("collateral and debt configuration is recorded apart from redemption terms",
    borrowRec.collateral_config && !borrowRec.redemption_terms && redeemRec.redemption_terms && !redeemRec.collateral_config && borrowRec.collateral_config.liquidation_threshold === "0.825");
}

// ── acceptance 2: nothing is inherited ──
{
  const pending = clone(fx.packets.redeem.stages); delete pending.settled_receipt;
  check("a request without a settlement receipt remains pending", A.reconcileRedemption(pending).state === "pending");
  const noReceipt = clone(fx.packets.borrow.debt); noReceipt.movements[0].receipt = null;
  check("a movement without a receipt does not reconcile", !A.reconcileLedger(noReceipt).ok);
  const feeUnknown = clone(fx.packets.borrow.debt); feeUnknown.fee_behavior = "unknown";
  check("unknown fee behaviour fails the ledger", A.reconcileLedger(feeUnknown).problems.includes("fee_behavior_unknown"));
  const recFee = clone(borrowRec); recFee.evidence.fee_behavior = "unknown";
  check("a record with unknown fee behaviour stays a candidate", A.resolve([recFee], q(borrowRec), ctx("2026-12-01T00:00:00Z")).verdict === "candidate" &&
    A.resolve([recFee], q(borrowRec), ctx("2026-12-01T00:00:00Z")).reason === "fee_behavior_unknown");
  const recImpl = clone(borrowRec); recImpl.evidence.implementation_verified = false;
  check("missing implementation evidence cannot inherit admission", A.resolve([recImpl], q(borrowRec), ctx("2026-12-01T00:00:00Z")).reason === "implementation_evidence_missing");
  const cases = [
    ["holder_class", "contract_account", "holder_unsupported"],
    ["chain_id", "eip155:42161", "other_network"],
    ["implementation_hash", "impl_a0", "other_version"],
    ["route", "supply", "route_not_covered"],
  ];
  for (const [k, v, reason] of cases) {
    const r = A.resolve(fx.records, q(borrowRec, { [k]: v }), ctx("2026-12-01T00:00:00Z"));
    check(`${k} = ${v}: unsupported (${reason}), not usable, no exposure figure`, r.verdict === "unsupported" && r.reason === reason && !r.usable && r.exposure === null, r);
  }
}

// ── acceptance 3: a material upgrade ──
{
  const before = A.resolve(fx.records, q(borrowRec), ctx("2026-12-05T00:00:00Z"));
  check("before the upgrade the borrow use is admitted (dated evidence intact)", before.verdict === "admitted" && before.usable);
  const after = A.resolve(fx.records, q(borrowRec), ctx("2026-12-10T12:00:00Z"));
  check("at the upgrade's cutoff (12:00) the dependent use is suspended", after.verdict === "suspended" && after.reason === "material_upgrade" && after.detail.suspended_from === "2026-12-10T12:00:00Z");
  check("one second earlier it is still admitted", A.resolve(fx.records, q(borrowRec), ctx("2026-12-10T11:59:59Z")).verdict === "admitted");
  check("the unaffected redemption use stays admitted through the upgrade", A.resolve(fx.records, q(redeemRec), ctx("2026-12-11T00:00:00Z")).verdict === "admitted");
  check("the new implementation has no coverage before its own record (unsupported, never inherited)",
    A.resolve(fx.records, q(borrowRec, { implementation_hash: "impl_a2" }), ctx("2026-12-11T00:00:00Z")).verdict === "unsupported");
  check("reinstatement with fresh evidence and a recorded review is admitted",
    A.resolve(fx.records, q(borrowRec, { implementation_hash: "impl_a2" }), ctx("2026-12-14T00:00:00Z")).verdict === "admitted");
  const stale = clone(fx.records); stale[2].evidence.collected_at = "2026-11-01T00:00:00Z";
  check("reinstatement on the old evidence is a candidate (reinstatement_requires_fresh_evidence)",
    A.resolve(stale, q(borrowRec, { implementation_hash: "impl_a2" }), ctx("2026-12-14T00:00:00Z")).detail.gaps.includes("reinstatement_requires_fresh_evidence"));
  const noReview = clone(fx.records); noReview[2].review = { reviewer: "fixture-reviewer", reviewed_at: "2026-12-01T00:00:00Z" };
  check("reinstatement without a review after the upgrade is a candidate (reinstatement_requires_review)",
    A.resolve(noReview, q(borrowRec, { implementation_hash: "impl_a2" }), ctx("2026-12-14T00:00:00Z")).detail.gaps.includes("reinstatement_requires_review"));
  check("the old implementation stays suspended after reinstatement (current coverage invalidated)",
    A.resolve(fx.records, q(borrowRec), ctx("2026-12-14T00:00:00Z")).verdict === "suspended");
  const wd = clone(fx.records); wd[1].withdrawn_at = "2026-12-20T00:00:00Z"; wd[1].withdrawn_reason = "issuer_closed_route";
  check("a withdrawn route resolves withdrawn with its reason", A.resolve(wd, q(redeemRec), ctx("2026-12-21T00:00:00Z")).verdict === "withdrawn" &&
    A.resolve(wd, q(redeemRec), ctx("2026-12-21T00:00:00Z")).reason === "issuer_closed_route");
  check("an overdue review returns the use to candidate", A.resolve(fx.records, q(redeemRec), ctx("2027-03-01T00:00:00Z")).reason === "review_overdue");
}

// ── acceptance 4: unavailable endpoint, unsupported claim, unapproved model are distinct ──
{
  const down = A.resolve(fx.records, q(redeemRec), ctx("2026-12-05T00:00:00Z", { endpoint: "unavailable" }));
  const unsup = A.resolve(fx.records, q(redeemRec, { asset: "ast_tbill_share_b" }), ctx("2026-12-05T00:00:00Z"));
  const model = A.resolve(fx.records, q(redeemRec), ctx("2026-12-05T00:00:00Z", { model: { id: "m2", approved: false } }));
  check("an unavailable endpoint: verdict unchanged (admitted), blocked_by endpoint_unavailable, not usable",
    down.verdict === "admitted" && JSON.stringify(down.blocked_by) === '["endpoint_unavailable"]' && !down.usable);
  check("an unsupported economic claim: verdict unsupported, blocked_by claim_unsupported", unsup.verdict === "unsupported" && unsup.blocked_by.includes("claim_unsupported"));
  check("an unapproved model: blocked_by model_unapproved, not usable", JSON.stringify(model.blocked_by) === '["model_unapproved"]' && !model.usable);
  check("none of the three is encoded as safe or as zero exposure", [down, unsup, model].every((r) => r.exposure === null && !r.usable && r.verdict !== "safe"));
  check("the three are distinguishable from each other", new Set([down, unsup, model].map((r) => r.blocked_by.join(","))).size === 3);
  check("another chain's admission is not evidence for this one (unsupported other_network, even with the same deployment id)",
    A.resolve(fx.records, q(redeemRec, { chain_id: "eip155:10" }), ctx("2026-12-05T00:00:00Z")).reason === "other_network");
  const prod = A.resolve(fx.records, q(redeemRec), { ...ctx("2026-12-05T00:00:00Z"), allowSynthetic: false });
  check("a fixture verdict cannot switch on production data: synthetic evidence resolves admitted but fixture_only and unusable",
    prod.verdict === "admitted" && prod.fixture_only === true && prod.usable === false);
}

// ── the proposed table holds the records and keeps the decision log append-only ──
{
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(fs.readFileSync(path.join(root, "test/fixtures/admission/proposed-economic-coverage.sql"), "utf8"));
  const ins = db.prepare(`INSERT INTO economic_coverage (id, matrix_version, chain_id, deployment, implementation_hash, config_hash, asset, route, holder_class, purpose,
    effective_from, effective_until, evidence_manifest, evidence_json, terms_json, exclusions_json, reviewer, reviewed_at, next_review, reinstates, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of fx.records) ins.run(r.id, fx.matrix_version, r.chain_id, r.deployment, r.implementation_hash, r.config_hash, r.asset, r.route, r.holder_class, r.purpose,
    r.effective_from, r.effective_until, r.evidence.manifest, JSON.stringify(r.evidence), JSON.stringify(r.collateral_config || r.redemption_terms), JSON.stringify(r.exclusions),
    r.review.reviewer, r.review.reviewed_at, r.next_review, r.reinstates || null, "2026-12-15T00:00:00Z");
  check("the proposed table stores all three records", db.prepare("SELECT COUNT(*) n FROM economic_coverage").get().n === 3);
  let dup = false; try { ins.run(...[borrowRec.id + "x", fx.matrix_version, ...KEY.map((k) => borrowRec[k]), borrowRec.effective_from, null, "m", "{}", null, "[]", null, null, null, null, "t"]); } catch { dup = true; }
  check("the same key and effective start cannot be recorded twice", dup);
  db.prepare("INSERT INTO economic_coverage_decisions VALUES (?,?,?,?,?,?,?,?)").run("dec_1", "cov_borrow_v1", "suspended", "material_upgrade", "2026-12-10T12:00:00Z", "fixture-reviewer", "2026-12-10T13:00:00Z", null);
  let upd = false; try { db.exec("UPDATE economic_coverage_decisions SET verdict = 'admitted'"); } catch { upd = true; }
  let del = false; try { db.exec("DELETE FROM economic_coverage_decisions"); } catch { del = true; }
  check("the decision log refuses update and delete", upd && del);
  let route = false; try { ins.run("cov_bad", fx.matrix_version, "eip155:1", "d", "i", "c", "a", "swap", "h", "p", "2026-01-01T00:00:00Z", null, "m", "{}", null, "[]", null, null, null, null, "t"); } catch { route = true; }
  check("an unknown route is refused by the table", route);
}

// ── what nobody stated never admits a use ──
{
  const at = "2026-12-05T00:00:00Z";
  const go = (over = {}, c = {}) => A.resolve([{ ...clone(borrowRec), ...over }], q(borrowRec), ctx(at, { upgrades: [], ...c }));
  const up = { chain_id: borrowRec.chain_id, deployment: borrowRec.deployment, implementation_hash: "impl_x", at: "2026-12-01T00:00:00Z", material: true };
  check("control: the stated record is admitted and usable", go().usable === true, go());
  for (const [name, u] of [["whose materiality is not stated", { ...up, material: undefined }], ["with no date", { ...up, at: null }], ["with an unreadable date", { ...up, at: "soon" }]])
    check(`an upgrade ${name} suspends the use as unresolved`, go({}, { upgrades: [u] }).verdict === "suspended" && go({}, { upgrades: [u] }).reason === "upgrade_unresolved", go({}, { upgrades: [u] }));
  check("an upgrade stated to be immaterial, or later than the question, does not suspend it",
    [{ ...up, material: false }, { ...up, at: "2026-12-06T00:00:00Z" }].every((u) => go({}, { upgrades: [u] }).verdict === "admitted"));
  for (const v of [undefined, null, "unknown"]) check(`next review ${v}: the use stays a candidate`, go({ next_review: v }).reason === "next_review_missing", go({ next_review: v }));
  check("a withdrawal with an unreadable date still withdraws", go({ withdrawn_at: "unknown" }).verdict === "withdrawn");
  for (const [name, c] of [["endpoint state", { endpoint: undefined }], ["upgrade history", { upgrades: undefined }], ["model approval", { model: undefined }]])
    check(`no stated ${name}: not usable, and the blocker is named`, go({}, c).usable === false && go({}, c).blocked_by.length === 1, go({}, c));
  check("evidence that does not say whether it is synthetic is treated as synthetic",
    go({ evidence: { ...borrowRec.evidence, synthetic: undefined } }, { allowSynthetic: false }).usable === false && go({ evidence: { ...borrowRec.evidence, synthetic: false } }, { allowSynthetic: false }).usable === true);
  const st = fx.packets.redeem.stages, bad = (f) => { const s = clone(st); f(s); return A.reconcileRedemption(s).state; };
  check("a redemption with a missing amount, a negative fee or an undated receipt is unreconciled, not settled and not an error",
    [(s) => delete s.claim, (s) => delete s.terms, (s) => { s.terms.fee = "-5"; }, (s) => delete s.transfer, (s) => { s.settled_receipt.at = null; }].every((f) => bad(f) === "unreconciled"));
}

// ── a review or evidence dated wrongly, and a reinstatement nobody declared ──
{
  const at = "2026-12-20T00:00:00Z", rec = borrowRec;
  const go = (over = {}, upgrades = []) => { const r = { ...clone(rec), ...over }; return A.resolve([r], q(r), ctx(at, { upgrades })); };
  const reviewed = (d) => ({ review: { ...rec.review, reviewed_at: d } }), collected = (d) => ({ evidence: { ...rec.evidence, collected_at: d } });
  check("a review dated after the question, or unreadable, does not admit", ["2027-04-01T00:00:00Z", "soon"].every((d) => go(reviewed(d)).reason === "review_date_invalid" && !go(reviewed(d)).usable));
  check("evidence with no date, an unreadable one or a later one does not admit", [undefined, "soon", "2027-04-01T00:00:00Z"].every((d) => go(collected(d)).reason === "evidence_date_invalid"));
  check("dated exactly at the question: admitted", go({ ...reviewed(at), ...collected(at) }).usable === true, go({ ...reviewed(at), ...collected(at) }));
  const up = { chain_id: rec.chain_id, deployment: rec.deployment, implementation_hash: rec.implementation_hash, at: "2026-12-10T12:00:00Z", material: true };
  const later = { effective_from: "2026-12-11T00:00:00Z" }, fresh = { ...later, ...collected("2026-12-11T06:00:00Z"), ...reviewed("2026-12-12T00:00:00Z") };
  check("a record that follows an upgrade needs newer evidence and a newer review, whether or not it declares `reinstates`",
    go(later, [up]).detail?.gaps?.join() === "reinstatement_requires_fresh_evidence,reinstatement_requires_review" && go(fresh, [up]).usable === true, [go(later, [up]), go(fresh, [up])]);
  check("…newer evidence alone, or a newer review alone, is not enough", go({ ...later, ...collected("2026-12-11T06:00:00Z") }, [up]).reason === "reinstatement_requires_review" && go({ ...later, ...reviewed("2026-12-12T00:00:00Z") }, [up]).reason === "reinstatement_requires_fresh_evidence");
  check("…a record that declares `reinstates` needs both even when no upgrade is listed", go({ ...later, reinstates: "cov_x" }).detail?.gaps?.length === 2 && go({ ...fresh, reinstates: "cov_x" }).usable === true);
  check("…an upgrade to this implementation with no date cannot be shown to be older", go(fresh, [{ ...up, at: null }]).verdict === "candidate");
  check("…an immaterial, later or other deployment's upgrade asks for nothing", [{ ...up, material: false }, { ...up, at: "2026-12-21T00:00:00Z" }, { ...up, deployment: "dep_other" }].every((u) => go(later, [u]).usable === true));
}

// ── gaps found by an independent review (2026-12-27) ──
{
  const at = "2026-12-20T00:00:00Z", rec = borrowRec;
  const mk = (over = {}, ev = {}) => ({ ...clone(rec), ...over, evidence: { ...rec.evidence, ...ev } });
  const go = (recs, c = {}, query) => A.resolve(recs, query ?? q(recs[0]), ctx(at, { upgrades: [], ...c }));
  const up = { chain_id: rec.chain_id, deployment: rec.deployment, implementation_hash: "impl_x", at: "2026-12-10T12:00:00Z", material: true };
  check("only `implementation_verified: true` is verified: the text \"false\" or \"pending\", or 1, is not", ["false", "pending", 1].every((v) => go([mk({}, { implementation_verified: v })]).reason === "implementation_evidence_missing"));
  const bare = mk(); delete bare.holder_class;
  check("a key field stated by neither side matches nothing", go([bare]).verdict === "unsupported" && go([bare]).reason === "claim_incomplete" && go([bare]).detail.missing.join() === "holder_class", go([bare]));
  const hex = mk({ deployment: "0xabcdef" });
  check("an address in another letter case is the same deployment, for the use and for its upgrade", go([hex], {}, q(hex, { deployment: "0xABCDEF" })).usable === true && go([hex], { upgrades: [{ ...up, deployment: "0xABCDEF" }] }).reason === "material_upgrade");
  const redated = mk({ effective_from: "2026-12-11T00:00:00Z", review: { reviewer: "r", reviewed_at: "2026-12-12T00:00:00Z" } }, { collected_at: "2026-12-11T06:00:00Z" });
  check("a new record for an implementation that was already replaced is suspended from the replacement", go([redated], { upgrades: [up] }).verdict === "suspended" && go([redated], { upgrades: [up] }).detail.suspended_from === up.at, go([redated], { upgrades: [up] }));
  check("…an upgrade at the record's own start counts too", go([mk()], { upgrades: [{ ...up, at: rec.effective_from }] }).verdict === "suspended");
  const back = { ...up, implementation_hash: rec.implementation_hash, at: "2026-12-10T18:00:00Z" };
  check("…unless a later change came back to it before the record started", go([redated], { upgrades: [up, back] }).usable === true && go([redated], { upgrades: [back, up] }).usable === true, go([redated], { upgrades: [up, back] }));
  check("…coming back after the record started still needs a new record", go([mk()], { upgrades: [up, back] }).verdict === "suspended");
  const cfg = { ...up, implementation_hash: rec.implementation_hash, config_hash: "cfg_2" };
  check("a material change of configuration alone suspends the use and names it", go([mk()], { upgrades: [cfg] }).verdict === "suspended" && go([mk()], { upgrades: [cfg] }).detail.config_hash === "cfg_2", go([mk()], { upgrades: [cfg] }));
  check("an upgrade entry with no deployment, no chain, or nothing in it could be this one: unresolved", [{ ...up, deployment: undefined }, { ...up, chain_id: null }, null].every((u) => go([mk()], { upgrades: [u] }).reason === "upgrade_unresolved"));
  const early = go([mk({}, { collected_at: "2026-12-19T00:00:00Z" })]);
  check("a review from before the evidence it reviews does not admit", early.reason === "review_before_evidence" && !early.usable, early);
  const wd = mk({ id: "z", withdrawn_at: "2026-12-01T00:00:00Z" });
  const next = mk({ id: "v2", effective_from: "2026-12-05T00:00:00Z" });
  check("after a withdrawal the next record needs newer evidence and a newer review", go([wd, next]).detail?.gaps?.join() === "reinstatement_requires_fresh_evidence,reinstatement_requires_review", go([wd, next]));
  check("…and with both it is admitted", go([wd, mk({ ...next, review: { reviewer: "r", reviewed_at: "2026-12-07T00:00:00Z" } }, { collected_at: "2026-12-06T00:00:00Z" })]).usable === true);
  check("two records with one key and one start: a withdrawn one decides, whatever the ids; otherwise neither does", go([wd, mk({ id: "a" })]).verdict === "withdrawn" && go([mk({ id: "b" }), mk({ id: "a" })]).reason === "records_conflict");
  check("a record with an unreadable start or end is not passed over", [{ effective_from: "bad" }, { effective_until: "bad" }].every((o) => go([mk({ id: "v2", ...o }), mk()]).reason === "effective_date_invalid"));
  const noTerms = mk(); delete noTerms.collateral_config;
  check("the route's own terms are required, and the other route's are refused", go([noTerms]).reason === "terms_missing" && go([mk({ redemption_terms: { fee: "5" } })]).reason === "terms_mixed");

  const L = (o) => A.reconcileLedger({ unit: "USDC", decimals: 6, fee_behavior: "known", opening: "0", movements: [{ id: "1", kind: "in", amount: "1", receipt: "r" }], fees: ["0"], rounding: "0", closing: "1", ...o });
  const two = (a, b) => L({ movements: [{ id: "1", kind: "in", amount: "1", receipt: a }, { id: "2", kind: "in", amount: "1", receipt: b }], closing: "2" });
  check("control: the plain ledger reconciles, and trailing zeros are not precision", L({}).ok && L({ closing: "1.00000000" }).ok && two("0xab", "0xcd").ok);
  check("amounts finer than the unit's decimals, no stated decimals, or a negative balance do not reconcile",
    [L({ movements: [{ id: "1", kind: "in", amount: "1.0000000001", receipt: "r" }], closing: "1.0000000001" }), L({ decimals: undefined }), L({ opening: "-5", closing: "-4" })].every((x) => !x.ok));
  check("one receipt in two letter cases is one receipt, and an object is no reference", !two("0xAB", "0xab").ok && !two("0xab", "0xAB").ok && !two({ tx: "a" }, { tx: "a" }).ok && !two({ tx: "a" }, { tx: "b" }).ok);
  const R = (f) => { const x = clone(fx.packets.redeem.stages); f(x); return A.reconcileRedemption(x).state; };
  check("a receipt with no reference, a failed one, an empty request, or one below the minimum is not settled",
    [(x) => delete x.settled_receipt.ref, (x) => { x.settled_receipt.status = "failed"; }, (x) => { for (const k of ["claim", "request", "entitlement", "transfer", "settled_receipt"]) x[k].amount = "0"; x.terms.fee = "0"; },
      (x) => { x.terms.minimum = "100000"; }, (x) => { x.terms.minimum = "some"; }].every((f) => R(f) === "unreconciled"));
  check("…a stated success at exactly the minimum is", R((x) => { x.settled_receipt.status = "success"; x.terms.minimum = "1000"; }) === "settled");
}

console.log(`\n${pass}/${pass + fail} economic-admission checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "economic-admission", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
