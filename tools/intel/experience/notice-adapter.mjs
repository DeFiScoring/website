/* INT-029 revocation notice -> the revoked-id list INT-070 and INT-072 read (#1138, #1140, #1097).
 *
 * Internal engineering-intelligence tooling only. INT-029 publishes
 * { schema: "intel.revocation-notice", version: 1, revoked_records: [{ record_id, digest, reason_code }], ... }.
 * Consolidation and promotion match lesson ids, source ids and digests against
 * one flat list. adaptNotice() maps the first onto the second:
 *
 *   record_id  is revoked, also when the entry names one digest: an experience
 *              source cites an id without a version, so which version it used
 *              is unknown, and the stricter reading applies
 *   digest     is revoked as well, for evidence and candidates cited by digest
 *
 * revoked_generations and min_generation number releases of the sync channel.
 * An experience generation has its own numbers, so they are not mapped: the
 * publisher must list the records of a bad release. The signature is not
 * checked here: pass the payload of a notice that verifyEnvelope() accepted.
 * A notice INT-029's own validator refuses is returned unchanged, and the
 * callers refuse it as notice_invalid.
 */
import { validateNotice as validateSigned, NOTICE_SCHEMA, POLICY_CAPS } from "../lib/revocation.mjs";

export const FLAT_NOTICE_SCHEMA = "intel.revocation-notice.v1";
const seconds = (iso) => iso.replace(/\.\d+Z$/, "Z");

export function adaptNotice(n) {
  if (n === null || typeof n !== "object" || n.schema !== NOTICE_SCHEMA) return n;
  // Shape only: at its own issue time a well-formed notice is in force. Callers with a clock check expires_at.
  let ok = false;
  try { ok = validateSigned(n, { channel: n.channel, nowS: Math.floor(Date.parse(n.issued_at) / 1000), policy: POLICY_CAPS }).ok; } catch { ok = false; }
  if (!ok) return n;
  const revoked = new Set();
  for (const r of n.revoked_records) { revoked.add(r.record_id); if (r.digest !== null) revoked.add(r.digest); }
  return { schema: FLAT_NOTICE_SCHEMA, sequence: n.sequence, issued_at: seconds(n.issued_at), expires_at: seconds(n.expires_at), revoked: [...revoked].sort() };
}

/** Has a notice with an expiry run out at `at`? A newer one may revoke more, so nothing new is built on it. */
export const noticeExpired = (n, at) => n != null && n.expires_at !== undefined && !(Date.parse(n.expires_at) > Date.parse(at));
