// assets/js/pro/usage-view.js
// ----------------------------------------------------------------------------
// View model for /dashboard/usage/ (#856, #860, #861). Pure functions over the
// frozen contract output in usage-sample.js; no DOM, no network. The screen
// keeps four things apart: the monthly plan, hosted AI usage (metered, priced,
// accepted before it runs), the legacy daily allowance, and assistants the
// customer brings, whose fees are never ours.
// ----------------------------------------------------------------------------

const NANO = 1_000_000_000n;

/** Plain-English text for a contract code. Unknown codes are shown as they are, never hidden. */
export const REASON_TEXT = Object.freeze({
  plan_includes_personal_reports: "Included in your plan. No AI is used.",
  legacy_plus_pdf: "PDF export is listed for Plus and Organization under current pricing.",
  not_offered_before_flag: "The preview for this action is disabled.",
  subscription_expired: "The paid term ended. Previously authorized local reports stay available.",
  existing_report_portability: "The authorized local report can still be exported.",
  account_restricted: "This account cannot start this operation.",
  not_entitled: "This account does not have access to this allowance.",
  plan_has_no_alerts: "This plan has no scheduled alerts.",
  plan_has_no_explanations: "This plan has no daily explanations.",
  daily_allowance_used: "This day's included allowance is used up. No hosted charge starts.",
  daily_allowance_unknown: "The daily counter is unavailable. The explanation is paused.",
  existing_public_export: "The public export remains available without signing in.",
  existing_local_export: "The file is built locally. No AI is used.",
  deterministic_no_inference: "Included. Calculated without AI.",
  daily_allowance: "Uses your daily explanation allowance. Not billed.",
  budget_reservation_required: "Metered. Runs only after you accept a price for it.",
  separate_opt_in_required: "Metered. Turn on hosted AI first.",
  metered_separately: "Metered separately from your plan.",
  upgrade_required: "Not in your plan.",
  not_confirmed: "Tick the box to accept the price first.",
  quote_changed_since_shown: "The price changed after it was shown. Review the new price.",
  quote_expired: "This price has expired. Get a new one.",
  insufficient_allowance: "This run could cost more than you have left this month.",
  over_ceiling_cap: "Your monthly AI ceiling would be exceeded. Nothing was reserved.",
  over_member_cap: "Your member limit would be exceeded. Nothing was reserved.",
  plan_downgraded: "Paused because the plan changed.",
  permission_withdrawn: "Paused because permission was withdrawn.",
  price_changed: "Paused because the price changed.",
  data_denied: "Paused because data access was denied.",
  book_changed: "Paused because the book changed.",
  billing_evidence_missing: "Paused because billing evidence is missing.",
  end_date: "Ended on its end date.",
  reconfirmation_required: "Confirm the schedule again before it resumes.",
  not_payer: "Only the payer and finance can see charges.",
  grant_revoked: "Billing access to this book was withdrawn. You can still return to your reports.",
  collection_disabled: "No payment is collected. Charges are shown for review only.",
  already_accepted: "The sample price has already been accepted.",
});
export const reasonText = (code) => (code == null ? "" : REASON_TEXT[code] || code);

/**
 * Money from the contracts: { nano, usd, label }. Exact, never rounded here.
 * A sub-cent amount is labelled, never shown as free; a missing amount is
 * "Unavailable", never 0.
 */
export function moneyText(m) {
  if (m == null || m.usd == null) return { text: "Unavailable", note: "unknown, not zero", state: "unknown" };
  return { text: `USD ${m.usd}`, note: m.label || "", state: m.label ? "small" : "priced" };
}

/** The plan-rights table: what each action uses. */
export function rightsRows(S) {
  const use = { none: "Nothing metered", legacy_allowance: "Daily allowance", metered_usage: "Hosted AI (metered)" };
  return S.rights.map((r) => ({
    action: r.action, label: r.label, allowed: r.allowed, uses: r.allowed || r.reason === "budget_reservation_required" ? use[r.consumes] : "Unavailable", ai: r.consumes === "metered_usage",
    detail: reasonText(r.reason) + (r.host_fees ? " Any fee is charged by the assistant's provider, not DeFi Scoring." : ""),
  }));
}

/** Rows for a quote: one per task, with rates, estimated and maximum tokens. */
export function quoteRows(q) {
  const multiplier = BigInt(q.tariff_multiplier);
  const rate = (value) => {
    const [whole, fraction = ""] = String(value).split(".");
    return usdOf((BigInt(whole) * NANO + BigInt(fraction.padEnd(9, "0").slice(0, 9))) * multiplier);
  };
  return q.lines.map((l) => ({
    task: TASK_LABEL[l.task] || l.task, model: l.model.replace("@cf/openai/", ""),
    rates: `USD ${rate(l.rates_usd_per_m.input)} in / ${rate(l.rates_usd_per_m.output)} out per million tokens`,
    estimate_tokens: `${l.estimated_tokens.input.toLocaleString("en-US")} in, ${l.estimated_tokens.output.toLocaleString("en-US")} out`,
    max_tokens: `${l.max_tokens.input.toLocaleString("en-US")} in, ${l.max_tokens.output.toLocaleString("en-US")} out`,
    estimate: moneyText(l.estimate), maximum: moneyText(l.maximum),
  }));
}
export const TASK_LABEL = Object.freeze({ portfolio: "Portfolio specialist", trade_flow: "Trade-flow specialist", source: "Source specialist", editor: "Shared editor" });

/**
 * Can the person accept this quote now? Mirrors price-acceptance.js:
 * an explicit tick, an unexpired quote, enough allowance.
 */
export function acceptanceState(q, { ticked, now }) {
  if (!q) return { can: false, reason: "no_quote" };
  if (q.sufficient === false) return { can: false, reason: "insufficient_allowance" };
  if (!(now < Date.parse(q.expires_at))) return { can: false, reason: "quote_expired" };
  if (ticked !== true) return { can: false, reason: "not_confirmed" };
  return { can: true, reason: null };
}

/** Minutes and seconds left on a quote at the simulated clock. */
export function expiresIn(q, now) {
  const s = Math.max(0, Math.floor((Date.parse(q.expires_at) - now) / 1000));
  return s === 0 ? "expired" : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

export function receiptRows(r) {
  const tokenCount = (n) => n == null ? "Unavailable" : n.toLocaleString("en-US");
  const parts = r.shared_editor ? [...r.specialists, r.shared_editor] : r.specialists;
  const rows = parts.map((s) => ({ part: TASK_LABEL[s.task] || s.task, input: tokenCount(s.input_tokens), output: tokenCount(s.output_tokens),
    amount: moneyText({ usd: usdOf(s.nano), label: small(s.nano) }), note: "" }));
  for (const w of r.waived_attempts) rows.push({ part: `${TASK_LABEL[w.task] || w.task}, attempt ${w.attempt}`, input: "—", output: "—",
    amount: moneyText({ usd: "0" }), note: `Not charged: ${w.reason}` });
  return rows;
}

/** Statement lines in the order the payer reads them; each kind is its own line. */
export function statementView(st) {
  if (!st.ok) return { ok: false, message: reasonText(st.code), period: st.visible?.period ?? null };
  return {
    ok: true,
    lines: [
      { kind: "Subscription", value: `${st.subscription.plan} · ${st.subscription.state}`, note: "Monthly plan. Separate from AI usage." },
      { kind: "API data quota", value: `${st.api_data_quota.used.toLocaleString("en-US")} of ${st.api_data_quota.limit.toLocaleString("en-US")} requests`, note: "Included in the plan. Not billed per request." },
      { kind: "Held for running AI work", value: moneyText(st.held.amount).text, note: [cap(moneyText(st.held.amount).note), st.held.pending_reconciliation.length ? `${st.held.pending_reconciliation.length} run waiting for reconciliation. It is not charged until reconciled.` : ""].filter(Boolean).join(". ") },
      ...st.billed_usage.map((l) => ({ kind: l.kind === "billed_usage" ? "Hosted AI run" : l.kind === "adjustment" ? "Adjustment" : "Reversal", value: moneyText(l.amount).text, note: [cap(moneyText(l.amount).note), `Price book ${l.rate_revision}`, l.disputed ? `Disputed (${l.disputed.reference} · ${l.disputed.state})` : ""].filter(Boolean).join(" · "), ref: l.job_id })),
      { kind: "Credits", value: moneyText(st.credits).text, note: "" },
      ...st.outstanding_invoices.map((i) => ({ kind: `Invoice ${i.id}`, value: i.amount ? moneyText(i.amount).text : "Unavailable", note: i.amount ? "" : `State ${i.state}: amount unknown, not zero` })),
    ],
    total_exact: moneyText(st.total.exact).text,
    total_rounded: `USD ${st.total.rounded_usd}`,
    frozen: st.frozen,
    collection: st.collection,
  };
}

/**
 * A ceiling typed as USD → integer nano-USD. Up to nine decimals, positive, no
 * exponent or sign. Lowering below what is already held or charged is allowed
 * (holds are kept), and says so.
 */
export function parseCeiling(text, usedNano) {
  const t = String(text ?? "").trim();
  if (!/^\d{1,6}(\.\d{1,9})?$/.test(t)) return { ok: false, message: "Enter an amount in USD, for example 0.05." };
  const [i, f = ""] = t.split(".");
  const nano = BigInt(i) * NANO + BigInt((f + "000000000").slice(0, 9));
  if (nano === 0n) return { ok: false, message: "Enter an amount above zero, or remove the ceiling." };
  const used = BigInt(usedNano ?? 0);
  return {
    ok: true, nano: nano.toString(), usd: usdOf(nano),
    note: nano < used ? "This is below what is already held or charged this month. Those amounts stay; no new AI run will start until next month." : "",
  };
}

/** Which recurring-review actions are offered in each state (recurring-review.js rules). */
export function recurringActions(status, pausedReason) {
  if (status === "active") return ["pause", "cancel"];
  if (status === "paused" && ["permission_withdrawn", "billing_evidence_missing"].includes(pausedReason)) return ["cancel"];
  if (status === "paused") return pausedReason === "user" ? ["resume", "cancel"] : ["reconfirm", "cancel"];
  return [];
}

/** How each money state is displayed and totalled (the #713 M25 state table, for customers). */
export const STATE_TABLE = Object.freeze([
  { state: "Charged", shown: "USD amount, exact to the nano-dollar", total: "In the exact total; rounded once at the statement" },
  { state: "Less than one cent", shown: "Exact amount, labelled “less than one cent”", total: "Same as charged. Never shown as free" },
  { state: "Held", shown: "Accepted maximum, on its own line", total: "Not charged. Released or charged when the run ends" },
  { state: "Waiting for reconciliation", shown: "Held, with the run named", total: "Not charged until provider usage matches the receipt" },
  { state: "Not charged", shown: "USD 0 with the reason", total: "Zero, with the reason kept" },
  { state: "Unavailable", shown: "“Unavailable”, unknown not zero", total: "Not totalled; the total is not stated" },
]);

function usdOf(nano) {
  const n = BigInt(nano), neg = n < 0n, a = neg ? -n : n;
  const s = (a / NANO).toString() + "." + (a % NANO).toString().padStart(9, "0");
  return (neg ? "-" : "") + s.replace(/0+$/, "").replace(/\.$/, ".0");
}
const cap = (t) => (t ? t[0].toUpperCase() + t.slice(1) : t);
function small(nano) { const n = BigInt(nano); return n > 0n && n < 10_000_000n ? "less than one cent" : null; }
export { usdOf };
