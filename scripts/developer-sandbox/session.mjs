import * as keys from '../../worker/lib/dev-keys.js';
import { routeV2 } from '../../worker/lib/ratings-v2.js';
import { AUTH_A, buildStore, T0 } from '../../test/fixtures/distribution/store.mjs';

export const FIXTURE_LIMIT = 6;
export const FIXTURE_OVERLAP_MS = 120_000;
const HOUR_MS = 3_600_000;
const ACTOR = 'test-sandbox-developer';
const random = (length) => Array.from(crypto.getRandomValues(new Uint8Array(length)),
  (byte) => byte.toString(16).padStart(2, '0')).join('');

export function createSandboxSession() {
  const { S, EX104, store } = buildStore();
  const stale = buildStore({ checkedAt: T0 }).store;
  const pepper = random(24);
  const keyStore = keys.emptyKeyStore();
  const counts = new Map();
  const counter = {
    increment(id, day) {
      const key = JSON.stringify([id, day]);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count;
    },
    read(id, day) { return counts.get(JSON.stringify([id, day])) ?? null; },
  };
  let now = T0 + 2 * HOUR_MS;
  let member = true;
  let draft = null;
  let current = null;
  let previous = null;
  let reveal = null;
  const isMember = (tenant, actor) => member && tenant === AUTH_A.tenant && actor === ACTOR;
  const options = () => ({ now, random, pepper, actor: ACTOR, isKeyAdmin: isMember });
  const cases = {
    rating: { path: `/v2/ratings/asset/${S.asset}` },
    unavailable: { path: `/v2/ratings/protocol/${S.protocol}` },
    evidence: { path: `/v2/evidence/${EX104}` },
    stress: { path: '/v2/stress', payload: { position: S.position, shock_pct: '-15' } },
    stale: { path: `/v2/ratings/asset/${S.asset}`, stale: true },
    denied: { path: `/v2/ratings/position/${S.otherBookPosition}` },
  };
  const selectedKey = (usePrevious) => usePrevious ? previous : current;
  const chooseKey = (issue) => {
    if (!issue.ok) return issue;
    previous = current;
    current = { id: issue.key.key_id, raw: issue.raw };
    reveal = issue.raw;
    return { ok: true };
  };

  return {
    cases,
    state(usePrevious = false) {
      const entry = selectedKey(usePrevious);
      const key = entry && keys.redact(keyStore.keys.get(entry.id));
      const day = new Date(now).toISOString().slice(0, 10);
      const usage = key ? keys.usageSeries(counter, key.quota_id, [day])[0] : null;
      const days = key ? keys.usageSeries(counter, key.quota_id, [2, 1, 0].map((back) =>
        new Date(now - back * 24 * HOUR_MS).toISOString().slice(0, 10))) : [];
      return { key, usage, days, previous: !!previous, draft: !!draft, canReveal: reveal !== null, member, now };
    },
    prepare(scopes) {
      if (!member) return { ok: false, code: 'permission_lost' };
      const next = keys.draftKey(keyStore, { tenant: AUTH_A.tenant, env: 'sandbox',
        scopes, books: AUTH_A.books, tenantBooks: AUTH_A.books, created_by: ACTOR,
        label: 'Fixture sandbox', expires_at: now + HOUR_MS }, options());
      if (next.ok) draft = next.draft_id;
      return next;
    },
    confirm() {
      if (!member) return { ok: false, code: 'permission_lost' };
      const issue = keys.confirmKey(keyStore, draft, options());
      draft = null;
      return chooseKey(issue);
    },
    cancel() {
      keys.cancelDraft(keyStore, draft, options());
      draft = null;
    },
    rotate() {
      if (!current) return { ok: false, code: 'no_key' };
      return chooseKey(keys.rotateKey(keyStore, current.id, { ...options(), overlap_ms: FIXTURE_OVERLAP_MS }));
    },
    revoke(usePrevious) {
      const entry = selectedKey(usePrevious);
      if (!entry) return { ok: false, code: 'no_key' };
      if (reveal === entry.raw) reveal = null;
      return keys.revokeKey(keyStore, entry.id, options());
    },
    revealOnce() {
      const value = reveal;
      reveal = null;
      return value;
    },
    endOverlap() { now += FIXTURE_OVERLAP_MS; },
    setMember(active) {
      member = active;
      if (!member) reveal = null;
    },
    async request(example, usePrevious = false) {
      const entry = selectedKey(usePrevious);
      const exampleStore = example.stale ? stale : store;
      const deps = { store: exampleStore, ctxFor(request) {
        const auth = keys.authenticate(keyStore, request.headers.get('authorization')?.slice(7),
          { now, pepper, isActiveMember: isMember });
        return { auth: auth.ok ? auth.auth : null, now, quota: keys.quotaFor(counter, { limitPerDay: FIXTURE_LIMIT }) };
      } };
      const request = new Request(`https://sandbox.invalid${example.path}`, {
        method: example.payload ? 'POST' : 'GET',
        ...(entry ? { headers: { authorization: `Bearer ${entry.raw}` } } : {}),
        ...(example.payload ? { body: JSON.stringify(example.payload) } : {}),
      });
      const response = await routeV2(request, deps);
      return { status: response.status, body: await response.json(), retryAfter: response.headers.get('retry-after') };
    },
  };
}
