// worker/lib/purpose-gate.js — connects the purpose policy (#745) to the outside
// channels: REST keys, AI tools, batch runs and stored batch results.
// Contract: docs/data-contracts/purpose-policy.md, "Where it is asked".
// ----------------------------------------------------------------------------
// ratings-v2.js asks `store.purpose(ask)` once per read, after tenant, scope and
// book are settled and before quota is charged. This module turns that question
// into one `decide()` call. It holds no records and makes none up: a subject it
// cannot resolve, or an authorization nobody recorded, is a denial.
// ----------------------------------------------------------------------------

import { auditRecord, decide } from './purpose-policy.js';

/** The purpose each kind is read for. No request can name another one. */
export const KIND_PURPOSE = Object.freeze({
  asset: 'protocol_monitoring', protocol: 'protocol_monitoring',
  wallet: 'customer_portfolio_analysis', position: 'customer_portfolio_analysis', book: 'customer_portfolio_analysis',
});
/** What each operation does with the record. A stress run computes from it; a batch takes a copy away. */
export const OP_ACTION = Object.freeze({
  rating: 'read_assessment', evidence: 'read_chain_fact', stress: 'compute_feature', report_status: 'read_assessment',
  portfolio: 'read_assessment', batch: 'export_assessment',
});
export const CHANNEL = Object.freeze({ rest: 'partner_api', mcp: 'ai_tool', batch: 'report_job' });

const own = (t, k) => (typeof k === 'string' && Object.hasOwn(t, k) ? t[k] : undefined);

/**
 * deps: {
 *   resolve(ask)     → { subject_type, subject_id } of the wallet, portfolio, asset or protocol, or null
 *   contextFor(ask)  → { grants, links?, disputes?, roleAllows, label_id? } as recorded now
 *   record(audit)?   → stores the minimal audit record; if it throws, the read is refused
 * }
 * The recipient is the AI host, or the tenant itself for its own key. Nothing here
 * depends on the plan. Exceptions are left to the caller, which refuses the read.
 */
export function purposeGate({ resolve, contextFor, record = null }) {
  if (typeof resolve !== 'function' || typeof contextFor !== 'function') throw new TypeError('purposeGate needs resolve and contextFor');
  return (ask) => {
    const ctx = contextFor(ask) ?? {};
    const req = {
      channel: own(CHANNEL, ask.channel), purpose: own(KIND_PURPOSE, ask.kind),
      action: ask.channel === 'batch' ? OP_ACTION.batch : own(OP_ACTION, ask.op),
      subject: resolve(ask), tenant: ask.tenant, recipient: ask.recipient ?? ask.tenant, at: ask.at, label_id: ctx.label_id,
    };
    const decision = decide(req, ctx);
    if (record) record(auditRecord(req, decision));
    return decision;
  };
}
