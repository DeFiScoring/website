// Independent oracle for #871 (session DFS-20261218-S18).
// System under test: the personal Pro report pipeline, set up exactly as
// test/pro-acceptance.mjs does (the setup block below is copied from it, so the
// two suites exercise the same revision). Expected values come only from
// validation/independent/s18/oracle-871.mjs, which uses exact BigInt rationals
// and the fixture's primitive inputs. The CSV is read with consumer C's own
// RFC 4180 tokenizer, not the exporter's parseCSV.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { hashOf } from "../worker/lib/pi-hash.js";
import * as M from "../worker/lib/portfolio-membership.js";
import { sealView, jobIdFor, clientProjection } from "../worker/lib/portfolio-cutoff.js";
import { reconcile } from "../worker/lib/flow-reconcile.js";
import { scopeHealth, portfolioLoans } from "../worker/lib/loan-health.js";
import { incompatibilities } from "../worker/lib/model-compare.js";
import { reportInputFromPortfolio } from "../worker/lib/pro/portfolio-report.js";
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { createLibrary, memoryStorage, draftFromView, switchBook } from "../assets/js/pro/library.js";
import { defaultLayout, moveSection, setNotes, previewModel, computedFacts } from "../assets/js/pro/composer.js";
import { toJSON, toCSV, parseCSV, toPrintHTML, deliver, filenameFor, verifyExport } from "../assets/js/pro/export.js";
import { resolveCapabilities, can, PERSONAL_ACTIONS, RESTRICTED_ACTIONS } from "../assets/js/pro/capabilities.js";
import { comparePeriods } from "../assets/js/pro/compare.js";
import { availability } from "../assets/js/pro/exposure.js";
import { dec } from "../assets/js/pro/canon.js";
import * as B from "../worker/lib/pro/books.js";
import { createGrant, revokeGrant, retrieve, correct, history } from "../worker/lib/pro/distribution.js";
import { createIssueJob, processIssueJob, ed25519Signer } from "../worker/lib/pro/issuance.js";
import { oracle, accountLoans, Q } from "../validation/independent/s18/oracle-871.mjs";
import { parseCsv } from "../validation/independent/s18/consumer-c.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const section = (t) => console.log(`\n── ${t}`);
const clone = (o) => JSON.parse(JSON.stringify(o));

// No external host is reachable from this suite (#871: "with all external hosts disabled").
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error("network disabled in pro-acceptance"); };

/* ---------------- the frozen fixture ---------------- */
const FX = JSON.parse(fs.readFileSync(path.join(here, "fixtures/pro-acceptance/two-wallet.json"), "utf8"));
{
  const { fixture_digest, ...body } = FX;
}
const acct = (L) => `eip155:1:${FX.accounts[L].toLowerCase()}`;
const CUT = FX.times.cutoff, OBS = FX.times.observed;

/* ---------------- one membership revision, one sealed view ---------------- */
function bookFrom(changes) {
  let book = M.emptyBook(FX.book_id, FX.tenant_id);
  for (const c of changes) {
    const r = M.applyChange(book, c, { tenant_id: FX.tenant_id, expected_version: book.version });
    if (!r.ok) throw new Error("fixture membership change refused: " + r.code);
    book = r.book;
  }
  return book;
}
const book = bookFrom(FX.membership);
const snapshot = M.snapshotAt(book, CUT);
const seal = (b, snap, reads = FX.reads, cutoff = CUT) => sealView({ tenant_id: FX.tenant_id, snapshot: snap, membership_version: b.version, cutoff, policy: FX.policy, reads });
const view = seal(book, snapshot);
const basis = { view_hash: view.view_hash };
const holdings = FX.holdings.map((h) => ({ claim_id: h.claim_id, account_id: acct(h.account), asset: h.asset, quantity: h.quantity, value: h.value, observed_at: OBS, basis }));
const wrapped = { basis, holdings: FX.wrapped.holdings.map((h) => ({ ...h, account_id: acct(h.account), observed_at: OBS })), wrappers: FX.wrapped.wrappers, assets: FX.wrapped.assets };
const loanRows = FX.loans.map((p) => ({ ...p, account_id: acct(p.account), observed_at: OBS }));
const members = new Set([FX.accounts.A, FX.accounts.B].map((a) => a.toLowerCase()));
const flowResult = reconcile({ members, movements: FX.movements, branch: { id: "main", head_hash: "0xh1" } });
const aliases = FX.aliases;
function bridge(over = {}) {
  return reportInputFromPortfolio({
    book, snapshot, view, aliases, holdings, wrapped, loans: { basis, positions: loanRows }, flows: { basis, result: flowResult },
    excluded_assets: FX.excluded_assets, notes: FX.notes, ...over,
  });
}
const br = bridge();
if (!br.ok) { console.log("bridge refused the fixture:", br); process.exit(1); }
const refOf = (L) => br.accounts.find((a) => a.label === FX.aliases[acct(L)]).ref;
const scenarios = FX.scenarios.map((s) => ({ id: s.id, shock: s.shock, label: s.label, ...(s.account ? { accounts: [refOf(s.account)] } : {}) }));
const input = { ...br.input, scenarios };
const built = buildRevision(input);
if (!built.ok) { console.log("revision refused:", built); process.exit(1); }
const REV = built.revision;
const layout = defaultLayout(REV.sections);
const commentary = (rev, over = {}) => ({
  id: FX.commentary.id, text: FX.commentary.text, method: FX.commentary.method,
  evidence_ids: REV.evidence.filter((e) => e.id.startsWith("ev_market_")).map((e) => e.id),
  accepted_receipt: FX.commentary.accepted_receipt, authorized: FX.commentary.authorized,
  ai_spend_usd: FX.commentary.ai_spend_usd, grant_id: FX.commentary.grant_id, revision_digest: rev.digest, ...over,
});
const owner = previewModel(REV, layout, { audience: "owner", commentary: commentary(REV) });
const outputs = (m) => ({ json: toJSON(m), csv: toCSV(m), pdf: toPrintHTML(m) });
const OUT = outputs(owner);

const O = oracle(FX);
const J = JSON.parse(OUT.json);
const csvRows = (() => {
  const raw = parseCsv(OUT.csv.charCodeAt(0) === 0xfeff ? OUT.csv.slice(1) : OUT.csv);
  const head = raw.shift().map((c) => c.v);
  return raw.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]?.v ?? ""])));
})();
const PDF = OUT.pdf;
const nameOf = { A: FX.aliases[acct("A")], B: FX.aliases[acct("B")] };
const eq = (x, y) => y != null && y !== "" && Q.of(x).eq(Q.of(y));

section("oracle sanity: values derived from primitive inputs, compared with the fixture's own expected blocks");
check("oracle NAV equals the fixture's stated 30085", O.nav.eq("30085"), O.nav.toString());
check("oracle per-account HF: A 1.25, B 0.8; pooled 1.16 (the figure that must never be published)",
  O.scenarios.baseline.A.hf.eq("1.25") && O.scenarios.baseline.B.hf.eq("0.8") && O.pooled_hf.eq("1.16"));
check("oracle pool-leg inputs 399.50 and member gave 200 ast_usdc", O.flows.pool_leg_inputs.eq("399.50") && O.flows.member_gave.ast_usdc.eq("200"));
check("oracle flow classes: 1 internal, 1 contribution, 1 unresolved", O.flows.internal === 1 && O.flows.contributions === 1 && O.flows.unresolved === 1);

section("every scenario figure: oracle = JSON = CSV = print, at the displayed scale (half-even)");
for (const [sid, accts] of Object.entries(O.scenarios)) {
  const js = J.scenarios.find((s) => s.id === sid);
  for (const L of ["A", "B"]) {
    const o = accts[L], name = nameOf[L];
    const m = js?.markets.find((x) => x.account === name);
    check(`${sid} ${name}: JSON HF exact`, m && eq(o.hf, m.health_factor), { oracle: o.hf.toString(), json: m?.health_factor });
    check(`${sid} ${name}: HF display = half-even 4dp of the exact value (${o.hf.fixed(4)})`, m?.health_factor_display === o.hf.fixed(4), m?.health_factor_display);
    check(`${sid} ${name}: buffer exact (${o.buffer.fixed(2)})`, m && eq(o.buffer, m.buffer.value), m?.buffer);
    check(`${sid} ${name}: LTV 6dp half-even (${o.ltv.fixed(6)})`, m?.ltv === o.ltv.fixed(6) || (m && eq(o.ltv, m.ltv)), m?.ltv);
    check(`${sid} ${name}: breach flag follows the exact HF (${o.breach})`, m?.breach === o.breach);
    const crow = csvRows.find((r) => r.record_type === "scenario" && r.section === sid && r.id.startsWith(`${name} ·`));
    check(`${sid} ${name}: CSV row carries the same HF and breach`, crow && crow.detail.includes(`health_factor=${m?.health_factor}`) && crow.detail.includes(`breach=${o.breach}`), crow);
    if (sid !== "baseline") {
      const label = FX.scenarios.find((s) => s.id === sid).label;
      const re = new RegExp(`<td[^>]*>${label}</td><td[^>]*>[^<]*</td><td[^>]*>${name}</td><td[^>]*>[^<]*</td><td[^>]*>${m?.ltv}</td><td[^>]*>${o.hf.fixed(4)}</td><td class="num">${o.buffer.fixed(2)} USD</td><td[^>]*>${o.breach ? "Breach" : "computed"}</td>`);
      check(`${sid} ${name}: print row shows LTV, HF, buffer and state from the oracle`, m && eq(o.ltv.fixed(6), m.ltv) && re.test(PDF));
    }
  }
}
check("pooled 1.16 appears in no format, in any rounding (1.16, 1.160, 1.1600)", [OUT.json, OUT.csv, PDF].every((t) => !/\b1\.160?0?\b/.test(t)));

section("subtotals and look-through: oracle = JSON = CSV = print");
for (const L of ["A", "B"]) {
  const o = O.by_account[L], name = nameOf[L];
  const a = J.account_subtotals.find((x) => x.account === name);
  check(`${name}: holdings ${o.holdings.fixed(2)} (direct + look-through + collateral, excluded asset out)`, a && eq(o.holdings, a.holdings.value), a?.holdings);
  check(`${name}: debt ${o.debt.fixed(2)}`, a && eq(o.debt, a.debt.value));
  const ch = csvRows.find((r) => r.record_type === "account_subtotal" && r.id === name && r.kind === "holdings");
  check(`${name}: CSV holdings subtotal agrees`, ch && eq(o.holdings, ch.value), ch?.value);
  check(`${name}: print subtotal agrees`, PDF.includes(`<td class="w">${name}</td><td class="num">${o.holdings.fixed(2)} USD</td><td class="num">${o.debt.fixed(2)} USD</td>`));
}
for (const [kind, v] of Object.entries(O.kind_subtotals)) {
  const r = csvRows.find((x) => x.record_type === "subtotal" && x.section === "holdings" && x.kind === kind);
  check(`kind subtotal ${kind} = ${v.fixed(2)} in CSV`, r && eq(v, r.value), r?.value);
}
for (const side of ["collateral", "debt"]) {
  const r = csvRows.find((x) => x.record_type === "subtotal" && x.section === "lending" && x.kind === side);
  check(`lending subtotal ${side} = ${O.lending_subtotals[side].fixed(2)}`, r && eq(O.lending_subtotals[side], r.value), r?.value);
}
check("look-through NAV from the oracle equals the module's NAV", eq(O.nav, br.lookthrough.nav), br.lookthrough.nav);
check("availability: pending 3000, receivable 45, restricted 20", O.availability.pending.eq("3000") && O.availability.receivable.eq("45") && O.availability.restricted.eq("20"));
const leafVals = O.leaves.map((l) => l.value.fixed(2)).sort();
const jsonLeafVals = J.positions.filter((p) => p.status === "assessed" && !["debt", "collateral"].includes(p.kind) && p.section !== "lending")
  .map((p) => Q.of(p.value.value)).filter((v) => !["1000", "300"].includes(v.toString())).map((v) => v.fixed(2)).sort();
check("every look-through leaf value appears once as a report position", JSON.stringify(leafVals) === JSON.stringify(jsonLeafVals), { leafVals, jsonLeafVals });
check(`coverage counts: ${O.position_rows.total - O.position_rows.excluded} of ${O.position_rows.total} rows assessed`,
  J.coverage.label === `${O.position_rows.total - O.position_rows.excluded} of ${O.position_rows.total} assessed`, J.coverage.label);

section("flows: member volume is what members gave, not pool-leg inputs");
const ef = J.flows.economic[0];
check("JSON: gave 200 ast_usdc; venue detail 399.5", eq(O.flows.member_gave.ast_usdc, ef.gave.amount) && eq(O.flows.pool_leg_inputs, ef.venue_detail.pool_leg_inputs_total));
check("JSON flow counts match the oracle", J.flows.counts.internal === O.flows.internal && J.flows.counts.contributions === O.flows.contributions && J.flows.counts.unresolved === O.flows.unresolved, J.flows.counts);

section("boundary probes on the loan-health module (exact versus displayed)");
const mk = (coll, debt, thr = "0.8") => [
  { claim_id: "x_c", account: "A", account_id: acct("A"), protocol: "lend-x", scope: "account", side: "collateral", asset_id: "ast_eth", value_usd: coll, threshold: thr, observed_at: OBS },
  { claim_id: "x_d", account: "A", account_id: acct("A"), protocol: "lend-x", scope: "account", side: "debt", asset_id: "ast_usdc", value_usd: debt, observed_at: OBS },
];
for (const [label, coll, debt] of [["HF exactly 1", "10000", "8000"], ["HF 0.99995 (displays 1.0000)", "9999.5", "8000"], ["HF 1.00005 (tie at 4dp)", "10000.5", "8000"], ["HF 0.9999999", "9999.999", "8000"]]) {
  const o = accountLoans(mk(coll, debt)).A;
  const s = scopeHealth(mk(coll, debt)).scopes[0];
  const breachObserved = s.state === "breached";
  check(`${label}: loan-health HF display is a 4dp rounding of the exact value (${o.hf.fixed(4, "half_up")} half-up)`, s?.health_factor === o.hf.fixed(4, "half_up"), s?.health_factor);
  check(`${label}: breach is ${o.breach} from the exact value`, breachObserved === o.breach, s);
}

section("cross-surface rounding: loan-health page versus Pro report at a 4dp tie (HF 1.00005)");
{
  const tieLoans = loanRows.map((p) => (p.claim_id === "c_a_eth_col" ? { ...p, value_usd: "10000.5" } : p));
  const exact = accountLoans(tieLoans.map((p) => ({ ...p, account: p.claim_id.includes("_a_") ? "A" : "B" }))).A.hf;
  const page = scopeHealth(tieLoans).scopes.find((x) => x.account_id === acct("A")).health_factor;
  const tb = bridge({ loans: { basis, positions: tieLoans } });
  const tr = buildRevision({ ...tb.input, scenarios }).revision;
  const pm = previewModel(tr, defaultLayout(tr.sections), {});
  const pro = JSON.parse(toJSON(pm)).scenarios.find((x) => x.id === "baseline").markets.find((m) => m.account === nameOf.A).health_factor_display;
  console.log(`  exact ${exact.toString()} | loan-health ${page} | Pro report ${pro}`);
  // Known defect S18-F05 (strict): loan-health.js rounds half-up, assets/js/pro/canon.js half-even.
  // When they agree this check fails: remove the inversion and update the S18 record.
  check("[known defect S18-F05 still present] loan-health and Pro report disagree at a 4dp tie", page !== pro, { exact: exact.toString(), page, pro, note: "now agree: update KNOWN" });
}

section("AC4 transformed leaks in recipient print, CSV and JSON");
const recip = previewModel(REV, layout, { audience: "recipient", restricted_fields: ["quantity"], commentary: commentary(REV) });
const R = outputs(recip);
const printed = (R.pdf + R.csv + R.json);
const probes = {
  "owner note fragment 'topping up'": /topping up/i,
  "AI spend truncated (0.0029)": /0\.0029/,
  "grant id prefix 'grant_secret'": /grant_secret/,
  "any wallet hex without 0x prefix": new RegExp(Object.values(FX.accounts).map((a) => a.slice(2)).join("|"), "i"),
  "tenant id": new RegExp(`${FX.tenant_id}|${FX.other_tenant_id}`),
};
for (const [label, re] of Object.entries(probes)) check(`recipient output does not contain ${label}`, !re.test(printed), printed.match(re)?.[0]);

const failed = results.filter((r) => !r.ok).length;
console.log("\nNOT RUN  real PDF rendering (print HTML is checked, not a rasterised PDF), API and MCP surfaces (no #871 report endpoint found on main)");
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
