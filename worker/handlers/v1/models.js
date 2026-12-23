// worker/handlers/v1/models.js — model registry reads, /api/v1 (#176, #185).
// ----------------------------------------------------------------------------
//   GET /api/v1/models                       every registered version
//   GET /api/v1/models/{id}                  one version: parameters and transition history
//   GET /api/v1/models/{id}/transitions      its transitions (roles and reasons, no people)
//   GET /api/v1/models/changelog?family=     one entry per promoted version, newest first
// {id} is `<family_id>@<version>`, URL-encoded or not. Returns null for any
// other path. Declared in V1_ROUTES (worker/handlers/v1/index.js).
//
// Public fields only: roles, never people; no author or reviewer fields, no
// code revision; shadow evaluations and impact reports are never read here.
// ----------------------------------------------------------------------------

import { envelope, respond, errorBody, ERROR_CODES } from '../../lib/read-envelope.js';
import { listModelsPublic, getModelPublic } from '../../lib/model-registry.js';
import { listTransitionsPublic, changelog } from '../../lib/model-change.js';

export const MODELS_READ_VERSION = '1';
const METHODOLOGY_URL = '/docs/models/registry/';
const PREFIX = '/api/v1/models';
const VERSION_ID = /^[a-z0-9][a-z0-9_-]{0,63}@[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/;
const FAMILY_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export async function handleV1Models(request, env, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/')) return null;
  if (url.pathname === PREFIX + '/history') return null;   // handleV1History (#252)
  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  let parts;
  try { parts = url.pathname.slice(PREFIX.length).split('/').filter(Boolean).map(decodeURIComponent); }
  catch { return fail('invalid_id', 'malformed model id'); }
  if (parts.length > 2 || (parts.length === 2 && parts[1] !== 'transitions')) return fail('not_found', 'no such /api/v1/models route');
  if (parts.length && parts[0] !== 'changelog' && !VERSION_ID.test(parts[0])) return fail('invalid_id', 'a model id is <family_id>@<version>');
  const family = url.searchParams.get('family');
  if (parts[0] === 'changelog' && (parts.length !== 1 || !FAMILY_ID.test(family || ''))) return fail('invalid_parameter', 'family is required');

  const db = env?.HEALTH_DB;
  let data, status = 'populated';
  try {
    if (!db) throw new Error('no database binding');
    if (!parts.length) {
      data = await listModelsPublic(db);
      if (!data.length) status = 'none-yet';
    } else if (parts[0] === 'changelog') {
      data = await changelog(db, family);
      if (!data.length) status = 'none-yet';
    } else {
      const model = await getModelPublic(db, parts[0]);
      if (!model) return fail('not_found', 'no registered model version with this id');
      data = parts[1] === 'transitions' ? await listTransitionsPublic(db, parts[0]) : model;
    }
  } catch (e) {
    console.error('[v1 models] read failed:', e?.message || e);
    return fail('registry_unavailable', 'the model registry cannot be read');
  }
  const body = envelope({ data, status, asOf: now, knownAt: now, now, policyVersion: MODELS_READ_VERSION, self, methodologyUrl: METHODOLOGY_URL });
  return respond(body, { request });
}
