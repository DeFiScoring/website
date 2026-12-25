/**
 * Additive fields for the frozen legacy score payloads (#180).
 *
 * Pure: takes a legacy response body and returns a new body with ONLY new
 * keys added. No legacy key is removed, renamed, retyped or given a new value;
 * a body that already carries one of the new keys is refused rather than
 * overwritten. The values come from the #174 legacy inventory, so the scale and
 * direction stated here cannot drift from the documented contract.
 *
 *   quantity  the quantity the number is inventoried as  (#174)  wallet payload only
 *   scale    { min, max, direction, bands_ref }          (#174)
 *   model    { family_id, version, superseded_by }      protocol payload only
 *
 * The protocol payload gets no `quantity`. The #174 inventory names the
 * Protocol Safety Score's quantity `risk_severity` (non-conforming: it runs
 * the other way), and no unversioned route may carry an asset-severity value
 * (#180; test/api-legacy-shapes.mjs refuses `quantity: "risk_severity"`). Owner
 * ruling, 2026-12-18: the legacy protocol payload carries no `quantity`;
 * `scale.direction` says how the number reads.
 *
 * The pure adapters add no `subject`. The wallet payload already carries it as
 * `{ subject_type, subject_id }`, set by the handler (#156, worker/lib/subject.js),
 * and it passes through untouched like every other key the body has. The
 * protocol `subject` needs the registry, so only serveLegacyProtocol adds it,
 * when the route passes it the slug and the database: the slug's `prt_` id from
 * its current registry mapping (#159, protocolSubjectForSlug), never as
 * `{ type, id }`. A slug with no current mapping gets no `subject`.
 *
 * Served (#180): GET /api/wallet-score returns walletAdditive(body), and the
 * /api/score/{slug} route passes its body, slug and database through
 * serveLegacyProtocol at serve time. Stored copies (score cache, last-good, abstention cache) are the
 * handler's own payload, without these keys, so a replay never meets a clash.
 * POST /api/health-score is not wired: its future waits on #173.
 * Asset risk severity never appears here (it lives only under /api/v1).
 */
import { LEGACY_INVENTORY } from './quantity.js';
import { protocolSubjectForSlug } from './subject.js';

/** What each payload may gain here. The wallet payload already has its own `model` (a version string). */
export const ADDITIVE_KEYS = Object.freeze({
  wallet: Object.freeze(['quantity', 'scale']),
  protocol: Object.freeze(['scale', 'model']),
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
 * GET /api/score/{slug} body → body plus scale and model. No `subject`:
 * a slug is not a protocol subject id (#159). No `quantity`: the inventoried
 * one is `risk_severity`, which no unversioned route may carry (see above).
 * `scale.direction` says the number runs opposite to asset risk severity.
 */
export function protocolAdditive(body, { model = LEGACY_PROTOCOL_MODEL } = {}) {
  return add(body, {
    scale: scaleOf('protocol_safety_score'),
    model: { family_id: model.family_id, version: model.version, superseded_by: model.superseded_by ?? null },
  });
}

/**
 * What the /api/score/{slug} route serves. A score-shaped body (it states a
 * data `status` and a `score`, null included: scored, partial, stale, an
 * abstention or unavailable) gains scale and model, so the scale is
 * stated scored or not. Anything else (an invalid slug, an unknown protocol,
 * a non-object body) is returned as it is. A body that already carries one of
 * the keys is refused, as in protocolAdditive, never overwritten.
 */
export function serveProtocolAdditive(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  if (!('status' in body) || !('score' in body)) return body;
  return protocolAdditive(body);
}

/**
 * GET /api/score/{slug} Response → the same Response, its score-shaped body with
 * scale and model added. Status and headers kept.
 *
 * With { slug, db } it also states the protocol `subject` (#156), when the slug
 * has a current registry mapping. The lookup is one indexed read and is made
 * only for a score-shaped body. No mapping, no database or a failed read all
 * leave the answer as it is without a subject: the score is never held back.
 *
 * A resolved subject also gains `critical_condition` (#525): the conditions
 * recorded on overrides in force for that protocol now, or "no critical
 * condition recorded as of <date>". It is shown beside the number and never
 * changes it. If the overrides cannot be read the field is left out, so a
 * failed read never reads as "none recorded". The reader is passed in by the
 * router (`conditionFor`, overrides.js currentCondition): legacy code imports
 * no asset-risk module (test/api-legacy-shapes.mjs).
 */
export async function serveLegacyProtocol(res, { slug = null, db = null, conditionFor = null, now = new Date().toISOString() } = {}) {
  const body = await res.clone().json().catch(() => null);
  const out = serveProtocolAdditive(body);
  if (out === body) return res;
  // The route accepts a slug in any case and keys its caches in lower case.
  const subject = typeof slug === 'string' ? await protocolSubjectForSlug(db, slug.toLowerCase()) : null;
  if (!subject) return new Response(JSON.stringify(out), { status: res.status, headers: res.headers });
  const critical_condition = conditionFor ? await conditionFor(db, subject, now).catch(() => null) : null;
  return new Response(JSON.stringify(add(out, { subject, ...(critical_condition ? { critical_condition } : {}) })), { status: res.status, headers: res.headers });
}
