// #865 Analyze panel and side-by-side review in Chromium at 390×844, 320×568 (keyboard open) and 1440×900.
import * as V from "../worker/lib/analysis-studio-view.js";
import * as C from "../worker/lib/claim-verify.js";
import * as S from "../worker/lib/usage-statement.js";
import { createRequire } from "node:module";
const { chromiumLaunchOptions } = createRequire(import.meta.url)("./browser-harness.cjs");

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const NOW = Date.parse("2026-12-15T12:00:00Z");
const M20 = "@cf/openai/gpt-oss-20b";
const facts = { book_id: "book_north", cutoff: NOW, loans: { "acct-B": { hf: "0.8" } }, pnl: { net: "17.4", internal_transfers: "200" }, prices: {}, exposure: { net: "4100" }, governance: {}, sources: {},
  coverage_statement: "Coverage: 2 of 3 positions assessed.", abstentions: ["P-02 (oracle price missing)"] };
const verification = C.verifyClaims([
  { task: "portfolio", claims: [{ id: "p1", kind: "health_factor", account_scope: "acct-B", value: "0.8", book_id: "book_north", sources: [] }] },
  { task: "trade_flow", claims: [{ id: "f1", kind: "health_factor", account_scope: "acct-B", value: "0.95", book_id: "book_north", sources: [] }, { id: "f2", kind: "net_pnl", value: "217.4", book_id: "book_north", sources: [] }] },
], facts);
const quote = S.buildQuote([{ task: "portfolio", model: M20, est_in: 2000, est_out: 350, max_in: 3000, max_out: 500 }], { payer_id: "p", book_id: "b", tariff_multiplier: 5, remaining_allowance_nano: 50_000_000n, now: NOW }).quote;
const result = { status: "complete", deterministic: "Account B HF 0.8 (breached at −15%: 0.68). Account A 1.25.", narrative: null,
  tasks: [{ task: "portfolio", state: "accepted" }, { task: "trade_flow", state: "rejected", reason: "critical_flag" }, { task: "source", state: "unavailable", reason: "rights_denied" }],
  verification: { disagreements: verification.disagreements, critical: verification.critical.map((c) => ({ claim_id: c.claim_id, critical: c.critical })), inserted: verification.inserted } };
const receipt = { specialists: [{ task: "portfolio", usd: "0.002525", nano: "2525000" }], shared_editor: null, waived_attempts: [{ task: "trade_flow", reason: "critical_flag" }], billable_total: { usd: "0.002525" }, unused_hold: { usd: "0.0012625" }, final_price_version: "synthetic-2026-12-15" };
const plan = { tasks: [{ task: "portfolio", fields: ["positions", "loan_health", "exposure"] }, { task: "trade_flow", fields: ["flows"] }, { task: "source", fields: ["news_claims"] }] };
const scope = { book: "Book North (C-017)", revision: "view-7", cutoff: "2026-12-15 12:00 UTC, block 24,000,000", disclosed: ["positions", "loan health", "flows"] };

console.log("markup rules");
const member = V.renderStudio({ role: "member", scope, quote, plan });
check("included scenario is the first choice and needs no payment or AI configuration", /data-action="run-included"/.test(member) && member.indexOf("run-included") < member.indexOf("start-hosted") && !/type="(?:text|number|email|tel)"|card number|api key/i.test(member), null);
check("scope, cutoff, disclosed data, estimate and hard maximum are shown before a paid start", /Evidence cutoff/.test(member) && /Disclosed to models/.test(member) && /Estimate <strong>0\.002525 USD<\/strong> \(less than one cent\)/.test(member) && /hard maximum <strong>0\.00375 USD/.test(member), null);
check("hosted specialists and connected assistant are independent choices", /start-hosted/.test(member) && /connected-assistant/.test(member), null);
const viewer = V.renderStudio({ role: "viewer", scope, quote, plan, result, receipt });
check("a viewer has no paid start, no payer switch and no cancel", !/start-hosted|switch-payer|data-action="cancel"/.test(viewer), null);
const full = V.renderStudio({ role: "member", scope, quote, plan, result, receipt });
check("each specialist shows status, allowed evidence and cost", /portfolio<\/th><td>accepted<\/td><td>positions, loan_health, exposure<\/td>\s*<td>0\.002525 USD/.test(full) && /trade_flow<\/th><td>rejected \(critical_flag\)<\/td><td>flows<\/td>\s*<td>waived/.test(full), null);
check("disagreement shows both positions with rules, not averaged", /portfolio: 0\.8 \(supported, rule matches_ledger\) vs trade_flow: 0\.95 \(contested/.test(full) && /not averaged/.test(full) && !/0\.875/.test(full), null);
check("withheld statements and unresolved exposure are visible", /f2: internal_transfer_as_profit/.test(full) && /Not assessed: P-02/.test(full), null);
check("hidden model reasoning is never rendered", !/reasoning/i.test(V.renderStudio({ role: "member", scope, plan, result: { ...result, reasoning: "chain of thought" } })), null);
for (const st of Object.keys(V.STATES)) {
  const h = V.renderStudio({ role: "member", scope, quote, plan, state: st });
  check(`${st}: alert with one safe action and no automatic retry`, new RegExp(`role="alert"[\\s\\S]*data-action="${st}"`).test(h) && !/setTimeout|retry\(/.test(h), null);
}
const draft = {};
check("a supported claim with its evidence can be pinned", V.pinToDraft(draft, verification, "p1").ok && draft.pinned[0].value === "0.8", draft);
const sameId = { ...verification, results: verification.results.map((v) => ({ ...v, claim_id: v.claim_id === "f1" ? "p1" : v.claim_id })) };
const loanBasis = { unit: "ratio", denominator: "debt_value_usd", method: "loan-health/1" };
const withEvidence = { ...result, verification: { ...result.verification, disagreements: result.verification.disagreements.map((d) => ({
  ...d, positions: d.positions.map((p) => ({ ...p, proof: { evidence_refs: ["loan-B-rev7"], basis: loanBasis } })),
})) } };
const proofMarkup = V.renderStudio({ role: "member", scope, quote, plan, result: withEvidence });
check("disagreements expose the frozen ledger evidence and method", proofMarkup.includes("loan-B-rev7") && proofMarkup.includes("loan-health/1"), null);
const typedDraft = {};
sameId.results[0].proof = { evidence_refs: ["loan-B-rev7"], basis: loanBasis };
check("a draft pin requires task identity for repeated claim IDs and carries the backing ledger evidence",
  V.pinToDraft(typedDraft, sameId, "p1").code === "ambiguous_claim"
  && V.pinToDraft(typedDraft, sameId, { claim_id: "p1", task: "portfolio" }).ok
  && typedDraft.pinned[0].evidence.includes("loan-B-rev7"), typedDraft);
check("a contested or withheld claim cannot be pinned", V.pinToDraft(draft, verification, "f1").code === "not_supported" && V.pinToDraft(draft, verification, "f2").code === "not_supported", null);
check("a rejected narrative cannot be inserted into the summary", V.insertNarrative(draft, { status: "fallback", narrative: "Pooled HF 1.16" }).code === "narrative_not_accepted" && !draft.narrative, null);

console.log("Chromium");
let chromium = null, browser = null;
try { ({ chromium } = await import("playwright")); browser = await chromium.launch(chromiumLaunchOptions()); } catch (e) { console.log("  - UNRUN: " + String(e.message).split("\n")[0]); }
if (browser) {
  try {
    const html = V.renderStudio({ role: "member", scope, quote, plan, result: withEvidence, receipt, pinned: draft.pinned, state: "expired_quote" });
    for (const [label, vp] of [["390×844", { width: 390, height: 844 }], ["320×568 with keyboard open (568 − 260)", { width: 320, height: 308 }], ["1440×900", { width: 1440, height: 900 }]]) {
      const page = await browser.newPage({ viewport: vp });
      await page.setContent(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"></head><body style="margin:0"><main>${html}</main></body></html>`);
      const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, buttons: document.querySelectorAll("button").length }));
      check(`${label}: no horizontal scroll`, m.sw <= m.cw, m);
      const seen = [];
      for (let i = 0; i < m.buttons + 2; i++) {
        await page.keyboard.press("Tab");
        const f = await page.evaluate(() => { const a = document.activeElement; if (!a || a === document.body) return null; a.scrollIntoView({ block: "nearest" }); const r = a.getBoundingClientRect(); const cs = getComputedStyle(a); return { a: a.dataset.action, visible: r.width > 0 && r.bottom > 0 && r.top < innerHeight, outline: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2, h: r.height }; });
        if (f) seen.push(f);
      }
      const actions = new Set(seen.map((f) => f.a));
      check(`${label}: every control is reachable by keyboard (${actions.size}/${m.buttons})`, actions.size === m.buttons, [...actions]);
      check(`${label}: focus is visible (≥2px outline) and each target is at least 44px tall`, seen.every((f) => f.visible && f.outline && f.h >= 44), seen);
      await page.close();
    }
  } finally { await browser.close(); }
}
console.log("  - UNRUN: real phone devices, screen-reader output and the #716 design frames (not available here)");

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
