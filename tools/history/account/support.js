// A request looked up by its id (#1883). It holds codes and amounts only: no key,
// address, hash, parameter or answer, so a person in support can see what
// happened and not what was asked.
//
// record: { request_id, at, organization, project, chain, method, status, code, charges: [ledger key] }
// The gateway's observer gives request_id, status and code today. It has to add
// the organization, project, chain, method and ledger keys (asked for on #1881).
import { ERRORS } from "../../../scripts/chain-history-spec.mjs";

export const REQUEST_ID = /^req_[a-z0-9]{1,64}$/;

/** What to do after a refusal, in one word, from the contract. */
export function adviceFor(code) {
  const e = ERRORS[code];
  if (!e) return null;
  return e.charged === null ? "repeat_same_key" : e.retryable ? "try_again_later" : "change_or_ask";
}
/** ledger.status is asked now, so a reversal after the answer shows too. Another organization's id looks like one that never existed, and so does a record that names none. */
export async function lookUp({ find, status }, { id, organization }) {
  const r = REQUEST_ID.test(id ?? "") ? await find(id) : null;
  if (!r || !organization || r.organization !== organization) return { ok: false, code: "not_found" };
  const charges = [];
  for (const key of r.charges) {
    const s = await status(key);
    charges.push(s.ok ? { state: s.receipt.state, credits: s.receipt.credits, units: s.receipt.usage.units, tariff_version: s.receipt.tariff_version, reason: s.receipt.reason } : { state: "unknown", credits: null, units: null, tariff_version: null, reason: null });
  }
  return { ok: true, request: { request_id: r.request_id, at: new Date(r.at).toISOString(), project: r.project, chain: r.chain, method: r.method, status: r.status, code: r.code, advice: adviceFor(r.code) }, charges };
}
