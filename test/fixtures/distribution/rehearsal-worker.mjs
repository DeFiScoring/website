// Fixture Worker for test/workerd-distribution.mjs (#807). Never deployed.
// It serves the real REST router and the real MCP server from one synthetic
// store, in workerd, with its state in local KV:
//   PUBLICATION  clock, last source check, whether the branch was replaced
//   BACKUP       grant and key snapshot
//   JOURNAL      revocations, written when they happen and kept apart from the backup
// The /_fixture/* controls stand in for the owner's own session.
import { routeV2 } from "../../../worker/lib/ratings-v2.js";
import * as K from "../../../worker/lib/dev-keys.js";
import * as G from "../../../worker/lib/mcp-grants.js";
import { createMcpServer } from "../../../worker/mcp/server.js";
import { hashOf } from "../../../worker/lib/pi-hash.js";
import { buildStore, quotaCounter, AUTH_A, T0 } from "./store.mjs";

const PEPPER = "fixture-pepper-not-secret", USER = "usr_a", BOOK = "book_north";
const TENANT = { id: AUTH_A.tenant, strict: false };
const TENANTS = new Map([[TENANT.id, TENANT]]);
const random = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
const json = (body, status = 200) => Response.json(body, { status });
let state = null;

async function load(env) {
  if (state) return state;
  const [backup, journal] = await Promise.all([env.BACKUP.get("latest", "json"), env.JOURNAL.get("latest", "json")]);
  if (!backup) return (state = { grants: G.emptyGrantStore(), keys: K.emptyKeyStore() });
  const grants = G.restoreGrants(backup.grants, { revocations: journal?.grants });
  const keys = K.restoreKeys(backup.keys, { revocations: journal?.keys });
  if (!grants.ok || !keys.ok) return null;   // no journal: serve nothing
  return (state = { grants: grants.store, keys: keys.store });
}

/** The store as published now. Replacing the branch adds a revision; the old one stays, marked superseded. */
function published({ checked_at, replaced_at, withheld }) {
  const { S, EX104, store } = buildStore({ checkedAt: checked_at });
  if (replaced_at) {
    const old = store.ratings.get(S.position).at(-1), evidence = store.evidence.get(EX104);
    const { id: _id, digest: _digest, ...facts } = evidence;
    const next = { ...facts, revision: "rev-p01-3", block: evidence.block + 1, captured_at: replaced_at,
      position: { ...evidence.position, collateral_usd: "13000" },
      inputs: evidence.inputs.map((i) => (i.name === "collateral_usd" ? { ...i, value: "13000" } : i)) };
    const id = "ev_0000000000000105";
    store.evidence.set(id, { id, ...next, digest: hashOf({ id, ...next }) });
    Object.assign(old, { superseded_at: replaced_at, superseded_by: "rev-p01-3" });
    store.ratings.get(S.position).push({ ...old, revision: "rev-p01-3", superseded_at: null, superseded_by: null, published_at: replaced_at, evidence_id: id });
  }
  if (withheld?.length) store.rights = () => withheld;
  return store;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pub = (await env.PUBLICATION.get("latest", "json")) ?? { now: T0, checked_at: T0 };
    const now = pub.now;
    const st = await load(env);
    if (!st) return json({ error: { code: "revocations_unavailable" } }, 503);
    const saveJournal = () => env.JOURNAL.put("latest", JSON.stringify({ grants: st.grants.revocations, keys: st.keys.revocations }));

    if (url.pathname === "/_fixture/connect") {
      const expires_at = now + 86_400_000;
      const p = G.proposeGrant(st.grants, { tenant: TENANT, user: USER, host: await request.json(), books: [BOOK], ownedBooks: [BOOK],
        scopes: ["rating:read", "evidence:read", "stress:run", "report:status"], expires_at, now, random });
      const g = G.confirmGrant(st.grants, p.proposal_id, { user: USER, now, random });
      return json({ id: g.grant_id, token: g.token_for_oauth_layer });
    }
    if (url.pathname === "/_fixture/key") {
      const d = K.draftKey(st.keys, { tenant: TENANT.id, env: "sandbox", scopes: AUTH_A.scopes, books: [BOOK], tenantBooks: [BOOK], label: "rehearsal",
        created_by: USER, expires_at: now + 86_400_000 }, { now, random });
      const k = K.confirmKey(st.keys, d.draft_id, { now, random, pepper: PEPPER, actor: USER });
      return json({ id: k.key.key_id, token: k.raw });
    }
    if (url.pathname === "/_fixture/revoke") {
      const { grant, key } = await request.json();
      if (grant) G.revokeGrant(st.grants, grant, { user: USER, now });
      if (key) K.revokeKey(st.keys, key, { now, actor: USER, isKeyAdmin: () => true });
      await saveJournal();
      return json({ ok: true });
    }
    if (url.pathname === "/_fixture/backup") {
      await saveJournal();
      await env.BACKUP.put("latest", JSON.stringify({ at: now, grants: G.snapshotGrants(st.grants), keys: K.snapshotKeys(st.keys) }));
      return json({ at: now });
    }

    const store = published(pub);
    if (url.pathname.startsWith("/v2/")) {
      return routeV2(request, { store, ctxFor(req) {
        const a = K.authenticate(st.keys, (req.headers.get("authorization") || "").replace(/^Bearer /, ""), { now, pepper: PEPPER, isActiveMember: () => true });
        return { auth: a.ok ? a.auth : null, quota: quotaCounter(), now };
      } });
    }
    return createMcpServer({ resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"], store, grants: st.grants,
      tenants: TENANTS, quota: quotaCounter(), now: () => now, mayRead: () => true }).fetch(request);
  },
};
