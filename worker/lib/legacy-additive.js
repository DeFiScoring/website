/**
 * Additive fields for the frozen legacy score payloads (#180).
 *
 * Pure: takes a legacy response body and returns a new body with ONLY new
 * keys added. No legacy key is removed, renamed, retyped or given a new value;
 * a body that already carries one of the new keys is refused rather than
 * overwritten. The values come from the #174 legacy inventory, so the scale and
 * direction stated here cannot drift from the documented contract.
 *
 *   subject  { type, id }                               (#110)
 *   quantity  the quantity the number is inventoried as  (#174)
 *   scale    { min, max, direction, bands_ref }          (#174)
 *   model    { family_id, version, superseded_by }      protocol payload only
 *
 * Not wired into the router: worker/index.js is a #200-coordinated file.
 * Asset risk severity never appears here (it lives only under /api/v1).
 */
import { LEGACY_INVENTORY } from './quantity.js';

export const ADDITIVE_KEYS = Object.freeze(['subject', 'quantity', 'scale', 'model']);
const BANDS_REF = Object.freeze({
  wallet_score: 'docs/api-migration.md#wallet-credit-score-get-apiwallet-score',
  protocol_safety_score: 'docs/api-migration.md#protocol-safety-score-get-apiscoreslug',
});
/**
 * The registered legacy protocol model (#176 registry: family `protocol-safety`,
 * version `legacy-2026`). Kept as a constant until the registry is on main; a
 * cross-check against registerLegacyModels() is added when #331 lands.
 */
export const LEGACY_PROTOCOL_MODEL = Object.freeze({ family_id: 'protocol-safety', version: 'legacy-2026', superseded_by: null });

const entry = (id) => LEGACY_INVENTORY.find((e) => e.id === id);
function scaleOf(id) {
  const e = entry(id);
  const m = /^(\d+)\s*[–-]\s*(\d+)/.exec(e.scale);
  return { min: Number(m[1]), max: Number(m[2]), direction: e.direction, bands_ref: BANDS_REF[id] };
}

function add(body, extra) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('legacy body must be an object');
  const clash = Object.keys(extra).filter((k) => k in body);
  if (clash.length) throw new Error(`refusing to overwrite legacy keys: ${clash.join(', ')}`);
  return { ...body, ...extra };
}

/** GET /api/wallet-score body → body plus subject, quantity and scale. Scored or not, the scale is stated. */
export function walletAdditive(body, { address }) {
  const e = entry('wallet_score');
  return add(body, { subject: { type: 'wallet', id: String(address).toLowerCase() }, quantity: e.quantity, scale: scaleOf('wallet_score') });
}

/**
 * GET /api/score/{slug} body → body plus subject, quantity, scale and model.
 * The quantity is the inventoried one; `scale.direction` says it runs opposite
 * to asset risk severity, and the inventory marks it non-conforming (#119).
 */
export function protocolAdditive(body, { slug, model = LEGACY_PROTOCOL_MODEL }) {
  const e = entry('protocol_safety_score');
  return add(body, {
    subject: { type: 'protocol', id: String(slug) }, quantity: e.quantity, scale: scaleOf('protocol_safety_score'),
    model: { family_id: model.family_id, version: model.version, superseded_by: model.superseded_by ?? null },
  });
}
