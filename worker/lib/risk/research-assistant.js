// worker/lib/risk/research-assistant.js
// ----------------------------------------------------------------------------
// Distribution I5 (#806): a cited research assistant with a deterministic
// fallback and human review.
//
// assist() never lets a model change a score, decide eligibility or write a
// personalised trade instruction. Every factual statement must resolve to a
// permitted passage of the evidence packet (checkDraft from #804). Anything
// unverifiable falls back to the approved template, labelled as such.
//
// - Internal-only tenants, a disabled feature or withdrawn consent: the
//   provider function is never called.
// - Output is tied to the model revision and evidence revision; a correction
//   is a new version that links the previous one.
// - A draft is never published automatically: status is `draft_for_review`
//   until a named human approves it, and the approver cannot be the system.
// Contract: docs/data-contracts/risk-explanations.md.
// ----------------------------------------------------------------------------
import { checkDraft, templateDraft } from "./explanation-eval.js";
import { SCORE_LIKE_KEYS } from "../ai-narrative.js";

export const ASSISTANT_VERSION = "research-assistant/1";
const TRADE = /\b(buy|sell|swap|short|long|rebalance into|move (your|funds)|you should (exit|enter|deposit|withdraw))\b/i;
const ELIGIBILITY = /\b(eligible|ineligible|approved for|qualif(y|ies) for|credit ?worthy)\b/i;

/** Why a sentence may not be shown to a member, whoever wrote it: [] when it may. */
export const wordingProblems = (text) => [...(TRADE.test(text ?? "") ? ["trade_instruction"] : []), ...(ELIGIBILITY.test(text ?? "") ? ["eligibility_determination"] : [])];

function forbidden(draft) {
  const out = [];
  for (const c of draft.claims ?? []) {
    for (const k of SCORE_LIKE_KEYS) if (k in c) out.push({ claim: c.id, reason: "score_field", field: k });
    for (const reason of wordingProblems(c.text)) out.push({ claim: c.id, reason });
  }
  return out;
}

/**
 * @param {object} p
 * @param {object} p.tenant      { id, internal_only }
 * @param {object} p.consent     { state: 'granted'|'withdrawn', at }
 * @param {boolean} p.ai_enabled
 * @param {object} p.kase        a joined case (evidence + required facts)
 * @param {Function} p.provider  async (packet) => draft; called only when allowed
 * @param {object} p.revisions   { model, evidence }
 */
export async function assist({ tenant, consent, ai_enabled, kase, provider, revisions, previous = null, timeout_ms = 10000 }) {
  const base = { version: ASSISTANT_VERSION, case: kase.id, evidence_revision: revisions.evidence, supersedes: previous?.id ?? null, status: "draft_for_review", provider_called: false };
  const fallback = (reason, extra = {}) => ({
    ...base, ...extra, source: "approved_template", model_revision: null, fallback_reason: reason,
    draft: templateDraft(kase), label: "Approved template (no generated text)",
    id: `${kase.id}@${revisions.evidence}#t${previous ? previous.n + 1 : 1}`, n: previous ? previous.n + 1 : 1,
  });
  if (tenant.internal_only) return fallback("internal_only_tenant");
  if (!ai_enabled) return fallback("ai_disabled");
  if (consent?.state !== "granted") return fallback("consent_withdrawn");
  let draft;
  // A provider that never answers falls back after `timeout_ms` (#806 residual).
  let timer;
  const TIMEOUT = Symbol("timeout");
  try {
    draft = await Promise.race([
      Promise.resolve().then(() => provider({ case: kase.id, question: kase.question, evidence: kase.evidence })),
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), timeout_ms); }),
    ]);
  } catch { return fallback("provider_unavailable", { provider_called: true }); } finally { clearTimeout(timer); }
  if (draft === TIMEOUT) return fallback("provider_timeout", { provider_called: true });
  if (!draft || typeof draft !== "object") return fallback("provider_unavailable", { provider_called: true });
  const bad = forbidden(draft);
  if (bad.length) return fallback("forbidden_content", { provider_called: true, rejected: bad });
  const check = checkDraft(kase, draft);
  if (check.blocked || check.critical || check.coverage !== 1) return fallback("unverifiable_draft", { provider_called: true, rejected: { critical: check.critical, missing_facts: check.missing_facts, checks: check.checks.filter((c) => c.status !== "supported") } });
  return { ...base, provider_called: true, source: "generated_checked", model_revision: revisions.model, draft, label: "Generated draft, every claim checked against cited evidence", id: `${kase.id}@${revisions.evidence}#m${previous ? previous.n + 1 : 1}`, n: previous ? previous.n + 1 : 1 };
}

/**
 * Human approval: a named reviewer, never the system or the model (#806
 * residual). The reviewer is a `reviewer:` or `user:` id; machine names
 * (assistant, bot, model and provider names) are refused, and when a roster
 * of human reviewers is supplied the id must be on it.
 */
const REVIEWER_ID = /^(reviewer|user):([A-Za-z0-9_-]{1,40})$/;
const MACHINE = /^(system|model|auto|assistant|bot|ai|llm|agent|claude|gpt|gemini|llama|mistral|workers-ai|openai|anthropic)/i;
export function approve(output, reviewer, { roster = null } = {}) {
  const m = typeof reviewer === "string" ? REVIEWER_ID.exec(reviewer.trim()) : null;
  if (!m || MACHINE.test(m[2]) || (roster && !roster.includes(reviewer.trim()))) return { ...output, status: "draft_for_review", approval_error: "named_human_reviewer_required" };
  return { ...output, status: "approved", approved_by: reviewer };
}

/** Pro reporting without AI: the deterministic report section is always available. */
export function reportSection(kase, assistantOutput) {
  return { facts: templateDraft(kase), narrative: assistantOutput?.status === "approved" ? assistantOutput.draft : null };
}
