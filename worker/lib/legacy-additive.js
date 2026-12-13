/**
 * Additive fields for the frozen legacy score payloads (#180).
 *
 * Pure: takes a legacy response body and returns a new body with ONLY new
 * keys added. No legacy key is removed, renamed, retyped or given a new value;
 * a body that already carries one of the new keys is refused rather than
 * overwritten. The values come from the #174 legacy inventory, so the scale and
 * direction stated here cannot drift from the documented contract.
 *
 *   quantity  the quantity the number is inventoried as  (#174)
 *   scale    { min, max, direction, bands_ref }          (#174)
 *   model    { family_id, version, superseded_by }      protocol payload only
 *
 * `subject` is not added here. The wallet payload already carries it as
 * `{ subject_type, subject_id }`, set by the handler (#156, worker/lib/subject.js),
 * and it passes through untouched like every other key the body has. The
 * protocol payload gets none until a slug maps to a `prt_` registry id (#159);
 * when it does, the reference is built with worker/lib/subject.js, never as
 * `{ type, id }`.
 *
 * Not wired into the router: worker/index.js is a #200-coordinated file.
 * Asset risk severity never appears here (it lives only under /api/v1).
 */
import { LEGACY_INVENTORY } from './quantity.js';

/** What each payload may gain here. The wallet payload already has its own `model` (a version string). */
export const ADDITIVE_KEYS = Object.freeze({
  wallet: Object.freeze(['quantity', 'scale']),
  protocol: Object.freeze(['quantity', 'scale', 'model']),
});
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

/** GET /api/wallet-score body → body plus quantity and scale. Scored or not, the scale is stated. The served `subject` is kept as it is. */
export function walletAdditive(body) {
  const e = entry('wallet_score');
  return add(body, { quantity: e.quantity, scale: scaleOf('wallet_score') });
}

/**
 * GET /api/score/{slug} body → body plus quantity, scale and model. No `subject`:
 * a slug is not a protocol subject id (#159).
 * The quantity is the inventoried one; `scale.direction` says it runs opposite
 * to asset risk severity, and the inventory marks it non-conforming (#119).
 */
export function protocolAdditive(body, { model = LEGACY_PROTOCOL_MODEL } = {}) {
  const e = entry('protocol_safety_score');
  return add(body, {
    quantity: e.quantity, scale: scaleOf('protocol_safety_score'),
    model: { family_id: model.family_id, version: model.version, superseded_by: model.superseded_by ?? null },
  });
}
