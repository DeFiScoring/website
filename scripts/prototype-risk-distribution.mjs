// Page data and bodies for the #805–#808 research prototypes. Imported by
// scripts/build-prototype-risk-pro.mjs, which wraps them in the shared page
// shell (banner, noindex, no network). Figures come from the real modules.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { templateDraft, checkDraft, joinCase } from "../worker/lib/risk/explanation-eval.js";
import * as S from "../worker/lib/risk/surface-parity.js";
import * as D from "../worker/lib/risk/diligence-annex.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));

/* ------------------------------ #805 ------------------------------ */
export function mobileReviewData() {
  return {
    book: "Book A (synthetic)",
    coverage: { priced: 9, total: 10, monetary: "unknown" },
    positions: [
      { id: "P1", label: "Lending receipt rNAT", kind: "wallet", value: "41,200 USD", state: "current", observed: "2026-12-10 11:40 UTC" },
      { id: "P2", label: "Stablecoin USDX", kind: "asset", value: "18,000 USD", state: "stale", observed: "2026-12-10 05:40 UTC (6 h old)" },
      { id: "P3", label: "Protocol L2 debt", kind: "protocol", value: null, state: "debt_unread", observed: "read failed" },
      { id: "P4", label: "Tokenized bill TBILL", kind: "rwa", value: "25,000 USD", state: "current", observed: "2026-12-10 11:00 UTC", method: "method changed 2026.09 → 2026.11" },
      { id: "P5", label: "Governance token GOV", kind: "asset", value: null, state: "unpriced", observed: "no price source" },
    ],
    duplicate: { a: "rNAT receipt", b: "NAT underlying", merged: "Counted once as claim C1" },
    leaves: ["Book label “Book A”", "Position labels P1–P5", "Short address 0xA1…9F (wallet 1)"],
    stays: ["Client name", "Full addresses", "Notes"],
    handoff: { snapshot: "RPT-0042 r1, 10 Dec 2026 12:00 UTC", correction: "r2, 11 Dec 2026: P2 price corrected 1.02 → 1.00", restriction: "Do not distribute outside the client team" },
    states: { changed_book: "The book changed after you started. Reload the latest snapshot; your disposition draft is kept.", missing_evidence: "Evidence EV-31 is missing. The report cannot be saved until it is attached or marked unknown.", blocked_sharing: "Sharing is blocked by the workspace policy. The report stays private." },
  };
}

/* ------------------------------ #806 ------------------------------ */
export function assistantData() {
  const corpus = json("validation/explanation/corpus.json"), key = json("validation/explanation/answer-key.json");
  const k = joinCase(corpus.cases.find((c) => c.id === "PG-A10"), key.cases["PG-A10"]);
  const facts = templateDraft(k);
  const draft = { claims: facts.claims.map((c) => ({ ...c })), restrictions: facts.restrictions };
  const halluc = JSON.parse(JSON.stringify(draft)); halluc.claims[0].value = "10";
  return {
    question: k.question,
    facts: facts.claims.map((c) => ({ text: c.text, cites: c.cites, caveats: c.caveats })),
    restrictions: facts.restrictions,
    draft_text: "Nine of the ten positions have a price. The value of the tenth is unknown, so the total exposure is a lower bound and monetary coverage is unknown.",
    draft_check: checkDraft(k, draft),
    rejected_check: checkDraft(k, halluc),
    evidence_revision: "ev-7", model_revision: "candidate (unrun)",
    states: {
      unavailable: "Generated text is unavailable. The approved facts below are complete without it.",
      revoked: "You withdrew consent for generated text on 5 Dec 2026. No request is sent to any model provider. Approved facts are shown.",
      disputed: "Claim 1 is disputed by reviewer R2 and is hidden from the draft until adjudicated.",
      corrected: "Corrected on 11 Dec 2026: evidence revision ev-8 replaces ev-7. The earlier draft is kept in history.",
    },
  };
}

/* ------------------------------ #807 ------------------------------ */
export function parityData() {
  const st = S.createStore();
  S.publish(st, { subject: "w1", scenario: "baseline", as_of: "2026-12-01T00:00Z", branch: "b1", values: { health: { value: "1.42" }, exposure_usd: { value: "120000" }, debt_usd: { missing: "debt_unread" } } });
  S.publish(st, { subject: "w1", scenario: "minus15", as_of: "2026-12-01T00:00Z", branch: "b1", values: { health: { value: "1.21" }, exposure_usd: { value: "102000" }, debt_usd: { missing: "debt_unread" } } });
  const view = (opt = {}) => {
    const outs = S.SURFACES.map((s) => S.render(st, s, { client: "c1", subject: "w1", scenario: "baseline", ...opt }));
    return { rows: outs.map((o) => ({ surface: o.surface, ...S.readBack(o) })), discrepancies: S.compare(outs).discrepancy_count };
  };
  const fresh = view(), shocked = view({ scenario: "minus15" });
  S.stall(st, "w1", "2026-12-02T00:00Z");
  const delayed = view(), historical = view({ historical: true });
  st.stalled.delete("w1");
  S.replaceBranch(st, { dropped: "b1", at: "2026-12-03T00:00Z", recompute: (v) => ({ branch: "b2", values: v.scenario === "baseline" ? { ...v.values, health: { value: "1.40" } } : v.values }) });
  const corrected = { ...view(), chain: st.corrections };
  S.revoke(st, "c1", "2026-12-04T00:00Z");
  const revoked = { rows: S.SURFACES.map((s) => ({ surface: s, ...S.readBack(S.render(st, s, { client: "c1", subject: "w1", scenario: "baseline" })) })), discrepancies: 0 };
  return { states: { fresh, shocked, delayed, historical, corrected, revoked } };
}

/* ------------------------------ #808 ------------------------------ */
export function annexData() {
  const base = { source: "src:attestation-1", observed_at: "2026-11-20", effective_at: "2026-11-01", restriction: "none", reviewer: "rev:R1", verification: "verified", recheck_at: "2027-02-01" };
  const subjects = [{ id: "USDX", kind: "stablecoin" }, { id: "rUSDX", kind: "lending_receipt" }, { id: "GOV", kind: "governance_token" }];
  const facts = [
    { ...base, subject: "USDX", attribute: "issuer", value: "Issuer X (fictional)" },
    { ...base, subject: "USDX", attribute: "reserve_composition", value: "withheld", restriction: "restricted_raw" },
    { ...base, subject: "USDX", attribute: "redemption_access", value: "members only; non-member route unconfirmed", verification: "unverified" },
    { ...base, subject: "rUSDX", attribute: "underlying", value: "USDX" },
    { ...base, subject: "rUSDX", attribute: "market", value: "Market M1" },
    { ...base, subject: "GOV", attribute: "issuer", value: "Foundation G (fictional)" },
    { ...base, subject: "GOV", attribute: "governance_role", value: "votes on risk parameters", recheck_at: "2026-11-30" },
  ];
  const inventory = [
    { id: "recon-1", kind: "deterministic_reconciliation", version: "2026.11", validation_state: "validated", approved_use: "position reconciliation", owner: "owner:ops" },
    { id: "stat-1", kind: "statistical_model", version: "tail/0.3", validation_state: "under validation", approved_use: "internal review only", owner: "owner:risk" },
    { id: "ai-1", kind: "ai_explanation", version: "research-assistant/1", validation_state: "unrun", approved_use: "draft for human review", owner: "owner:research" },
  ];
  const annex = D.buildAnnex({ subjects, facts, inventory, as_of: "2026-12-15", revision: 2, supersedes: 1 });
  return { annex, parity: D.exportParity(D.renderPdfModel(annex), D.renderPackage(annex)), external: D.externalUse({ scope_review: "passed" }) };
}
