// Mock hosted workflow for the shared two-wallet rehearsal.
import * as A from "../../../worker/lib/agent-plan.js";
import * as O from "../../../worker/lib/agent-orchestrator.js";
import { decide as planDecide } from "../../../worker/lib/plan-rights.js";
import { PayerLedger } from "../../../worker/lib/usage-ledger.js";
import { PRICE_BOOK } from "../../../worker/lib/usage-pricebook.js";
const M20 = "@cf/openai/gpt-oss-20b";

function mockBinding(hf, account_scope, book_id, sources = []) {
  const claim = { id: "p1", kind: "health_factor", account_scope, value: hf, direction: "higher_is_safer", book_id, sources };
  const b = { calls: 0, async run() { b.calls++; return { choices: [{ message: { content: JSON.stringify({ claims: [claim], summary: "" }) }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 350 } }; }, lookup: () => null };
  return b;
}

export function syntheticLedger(book) {
  return new PayerLedger({ payer_id: "pay_a", period: "2026-12", caps: { payer: 100_000_000n,
    members: { usr_a: 60_000_000n }, books: { [book]: 100_000_000n } }, policy_version: "pol-1", tariff_multiplier: 5n },
  // The current entitlement record, which the ledger reads before each hold and model call (#1344).
  { readHostedAuthority: () => ({ account_kind: "pro", flag: true, hosted_opt_in: true, policy_version: "pol-1", version: 1 }) });
}

export function hostedFixture({ view, ledger, accountScope, hf, coverage, exclusions, deterministic, evidence = [] }) {
  const { book_id, cutoff, membership_version } = view;
  const current_view = { ...view, consent_version: 1 };
  const compiled = A.compilePlan({ view, consent_version: 1, model: M20, scenario: "base",
    available: { trace: true }, mode: "single", specialists: ["portfolio"] });
  if (!compiled.ok || !compiled.plan?.tasks.length) throw new Error(`fixture plan refused: ${compiled.code}`);
  const { plan } = compiled;
  const scope = { member_id: "usr_a", book_id, tariff_revision: "t5", rate_revision: PRICE_BOOK.revision,
    policy_version: "pol-1", membership_version, current_membership_version: membership_version, permission: true,
    quote_expires_at: cutoff + 600_000, period: "2026-12", max_nano: 22_950_000n, plan_hash: plan.plan_hash };
  scope.acceptance = { kind: "quote", ref: "fixture-quote-hosted", member_id: scope.member_id, book_id,
    max_nano: String(scope.max_nano), plan_hash: plan.plan_hash, rate_revision: scope.rate_revision, tariff_revision: scope.tariff_revision,
    accepted_at: cutoff, expires_at: scope.quote_expires_at };
  const sources = Object.fromEntries(evidence.map(({ id, observed_at }) => [id, { as_of: Date.parse(observed_at), allowed_use: true }]));
  const ledgerFacts = { book_id, cutoff, loans: { [accountScope]: { hf } }, pnl: {}, prices: {}, exposure: {}, governance: {}, sources,
    coverage_statement: coverage, abstentions: exclusions };
  const binding = mockBinding(hf, accountScope, book_id, Object.keys(sources));
  const defaults = { plan, quote_key: "q-hosted-1", scope, ledger, binding, current_view, ledgerFacts,
    inputs: { pin: plan.tasks[0].pin, portfolio_measures: { hf: { [accountScope]: hf }, sources: Object.keys(sources) } },
    rights: { news: true }, epoch: 1, currentEpoch: () => 1, deterministic, now: cutoff, timeout_ms: 200, qualified_override: true };
  const store = O.emptyRunStore();
  return {
    plan, binding,
    decide: (optIn) => planDecide("pro", "hosted_specialist_run", { flag: true, hosted_opt_in: optIn, reservation_ok: true }),
    run: (over = {}) => O.runPlan(store, { ...defaults, ...over }),
    reject: () => O.runPlan(store, { ...defaults, quote_key: "q-hosted-2", binding: mockBinding("1.16", "pooled", book_id) }),
  };
}
