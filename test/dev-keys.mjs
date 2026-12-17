// #798 scoped developer keys, quota and the sandbox walk-through. Synthetic only.
// Keys feed the `tenant` dependency of the /api/v2 handler (#797, PR #898).
// Recovered from S15's stranded branch and ported; S12 criterion 23 fixed.
import * as K from "../worker/lib/dev-keys.js";
import { ratingsClient } from "../docs/api/v2/client.mjs";
import { loadHandler, memoryStore, REV, NOW } from "./fixtures/connectors/resolver.mjs";
import { readFileSync, readdirSync } from "node:fs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)?.slice(0, 400)}`); };
const H = 3600_000, DAY = 24 * H;
const PEPPER = "fixture-pepper-not-a-secret";
const ENV = { DEV_KEY_PEPPER: PEPPER, RATINGS_V2_ENABLED: "true" };
let seq = 0;
const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);
const members = new Set(["tn_a:usr_dev", "tn_a:usr_admin", "tn_b:usr_other"]);
const admins = new Set(["tn_a:usr_admin", "tn_b:usr_other"]);
const isActiveMember = (t, u) => members.has(`${t}:${u}`);
const isKeyAdmin = (t, u) => members.has(`${t}:${u}`) && admins.has(`${t}:${u}`);
const ks = K.emptyKeyStore();
const now = NOW;
const req = (o = {}) => ({ tenant: "tn_a", env: "sandbox", scopes: ["ratings:read", "evidence:read", "stress:run"], kinds: ["asset", "protocol", "wallet", "portfolio"], books: ["bk_ex104"],
  tenantBooks: ["bk_ex104", "bk_south"], expires_at: now + 30 * DAY, label: "fixture integration", created_by: "usr_dev", ...o });
const auth = (raw, t = now) => K.authenticate(ks, raw, { now: t, pepper: PEPPER, isActiveMember });
const issue = (o) => { const d = K.draftKey(ks, req(o), { now, random }); return K.confirmKey(ks, d.draft_id, { now, random, pepper: PEPPER, actor: "usr_dev" }); };
const { IMPL, handle } = await loadHandler();
console.log(`/api/v2 handler: ${IMPL}`);

console.log("issue, cancel, display once");
const d0 = K.draftKey(ks, req(), { now, random });
check("a draft previews scopes, kinds, books and expiry", d0.ok && d0.preview.books.join() === "bk_ex104" && d0.preview.kinds.includes("wallet"), d0);
K.cancelDraft(ks, d0.draft_id);
check("cancelling creation leaves no key and no draft", ks.keys.size === 0 && ks.drafts.size === 0);
check("confirming a cancelled draft fails", K.confirmKey(ks, d0.draft_id, { now, random, pepper: PEPPER, actor: "usr_dev" }).code === "no_draft");
const c1 = issue();
check("the raw key is returned once with a sandbox prefix", c1.ok && c1.display_once && /^dfs_sbx_[0-9a-f]{40}$/.test(c1.raw), c1);
const stored = JSON.stringify([...ks.keys.values(), ks.audit, c1.key]);
check("the store, audit log and metadata hold no raw key", !stored.includes(c1.raw) && K.findCredentials(stored).length === 0);
check("metadata is redacted (no hash, no secret)", !("hash" in c1.key) && c1.key.prefix.length < 14, c1.key);
check("an expired draft cannot be confirmed", (() => { const d = K.draftKey(ks, req(), { now, random }); return K.confirmKey(ks, d.draft_id, { now: now + K.DRAFT_TTL_MS + 1, random, pepper: PEPPER, actor: "usr_dev" }).code === "draft_expired"; })());
check("production key without approval is refused", K.draftKey(ks, req({ env: "production" }), { now, random }).code === "production_needs_approval");
check("a book outside the tenant is refused", K.draftKey(ks, req({ books: ["bk_east"] }), { now, random }).code === "book_not_in_tenant");
check("an unknown or write scope is refused", K.draftKey(ks, req({ scopes: ["ratings:write"] }), { now, random }).code === "invalid_scope");
check("a book-scoped kind without a book is refused (least privilege)", K.draftKey(ks, req({ books: [], kinds: ["wallet"] }), { now, random }).code === "book_scoped_kind_needs_book");
check("default kinds are public only (protocol, asset)", K.draftKey(ks, req({ kinds: undefined, books: [] }), { now, random }).preview.kinds.join() === "protocol,asset");
check("expiry beyond one year is refused", K.draftKey(ks, req({ expires_at: now + 400 * DAY }), { now, random }).code === "invalid_expiry");
check("server pepper is required (Cloudflare secret binding)", (() => { try { K.authenticate(ks, c1.raw, { now, isActiveMember }); return false; } catch { return true; } })());

console.log("tenant resolver for the /api/v2 handler");
const counter = { m: new Map(), lost: false,
  increment(k, d) { if (this.lost) throw new Error("lost"); const x = (this.m.get(k + d) || 0) + 1; this.m.set(k + d, x); return x; },
  read(k, d) { if (this.lost) throw new Error("lost"); return this.m.has(k + d) ? this.m.get(k + d) : null; } };
const resolver = (limit = 1000, t = now) => K.tenantResolver({ store: ks, counter, limitPerDay: limit, isActiveMember, now: () => t });
const bearer = (raw) => new Request("https://sandbox.invalid/api/v2/ratings/asset/sub_asset00001", { headers: { authorization: `Bearer ${raw}` } });
const tn = await resolver()(bearer(c1.raw), ENV);
check("a valid key resolves to { tenant_id, kinds, books, quota } (#797 shape)", tn && tn.tenant_id === "tn_a" && tn.books.join() === "bk_ex104" && typeof tn.quota.take === "function" && !("raw" in tn), tn);
check("no pepper bound → nothing authenticates", (await resolver()(bearer(c1.raw), {})) === null);
check("a key in the query string is ignored (header only)", (await resolver()(new Request(`https://x.invalid/api/v2/ratings/asset/sub_asset00001?key=${c1.raw}`), ENV)) === null);
check("a key without the route's scope resolves to null", (await resolver()(bearer(c1.raw), ENV, "reports:status")) === null);

console.log("walk-through: fixture call and evidence lookup");
const store = memoryStore();
const deps = (limit = 1000, t = now, s = store) => ({ tenant: (r, e) => resolver(limit, t)(r, e), store: s, now: () => t });
const fetchVia = (d) => async (request) => (await handle(request, ENV, d)) ?? new Response("{}", { status: 404 });
const client = ratingsClient({ base: "https://sandbox.invalid", key: c1.raw, fetchImpl: fetchVia(deps()), sleep: async () => {} });
const r1 = await client.rating("asset", "sub_asset00001");
check("step 1: the copyable client reads a fixture rating with coverage and as-of", r1.kind === "value" && r1.value && r1.as_of && r1.coverage?.assessed, r1);
const e1 = await client.evidence(r1.evidence[0]);
check("step 2: it follows the evidence pointer", e1.kind === "evidence" && e1.id === r1.evidence[0] && e1.digest, e1);
const missing = await client.rating("protocol", "sub_protocol01");
check("missing value: the client shows the reason, not a number", missing.kind === "no_value" && missing.reason === "insufficient", missing);
const stale = await client.rating("asset", "sub_asset00004");
check("stale status: retried once, then reported stale with retry-after", stale.kind === "no_value" && stale.reason === "stale" && stale.retry_after_s > 0, stale);
const sx = await client.stress("bk_ex104", REV.digest, ["0", "-0.15"]);
check("stress through the client: EX-104 HF 1.25 → 1.0625 with assumptions",
  sx.kind === "value" && sx.scenarios[0].markets[0].health_factor === "1.25" && sx.scenarios[1].markets[0].health_factor === "1.0625" && sx.assumptions.length > 0, sx);

console.log("revocation and quota on every endpoint");
const endpoints = [(c) => c.rating("asset", "sub_asset00001"), (c) => c.evidence("ev_asset_1"), (c) => c.stress("bk_ex104", REV.digest, ["-0.15"])];
const c2 = issue();
check("revocation by the creator without admin rights is refused", K.revokeKey(ks, c2.key.key_id, { now, actor: "usr_dev", isKeyAdmin }).code === "not_found");
check("revocation by a tenant key admin succeeds", K.revokeKey(ks, c2.key.key_id, { now, actor: "usr_admin", isKeyAdmin }).ok);
const revoked = ratingsClient({ base: "https://sandbox.invalid", key: c2.raw, fetchImpl: fetchVia(deps()), sleep: async () => {} });
const rv = await Promise.all(endpoints.map((f) => f(revoked)));
check("a revoked key is refused immediately on all three endpoints", rv.every((x) => x.reason === "unauthenticated"), rv);
check("authenticate names the reason internally", auth(c2.raw).code === "revoked");
const c3 = issue();
const tight = ratingsClient({ base: "https://sandbox.invalid", key: c3.raw, fetchImpl: fetchVia(deps(3)), maxRetries: 0 });
const first = await Promise.all(endpoints.map((f) => f(tight)));
const after = await Promise.all(endpoints.map((f) => f(tight)));
check("three calls fit a quota of 3, across endpoints", first.every((x) => x.kind !== "no_value"), first);
check("the fourth call on any endpoint is refused with quota + retry", after.every((x) => x.reason === "quota" && x.retry_after_s > 0), after);
counter.lost = true;
const lostR = await Promise.all(endpoints.map((f) => f(ratingsClient({ base: "https://sandbox.invalid", key: c1.raw, fetchImpl: fetchVia(deps()), maxRetries: 0 }))));
check("a lost counter fails closed on every endpoint (quota refusal, nothing served)", lostR.every((x) => x.reason === "quota"), lostR);
const series = K.usageSeries(counter, c3.key.key_id, ["2026-12-02"]);
check("usage chart with a lost counter shows unknown, not zero", series[0].requests === null && series[0].reason === "counter_unavailable", series);
counter.lost = false;
check("a day with no record is null with reason not_recorded", K.usageSeries(counter, c3.key.key_id, ["2026-12-01"])[0].reason === "not_recorded");

console.log("cross-tenant management (S12 #798 criterion 23)");
const victim = issue();
const before = JSON.stringify(ks.keys.get(victim.key.key_id));
check("a key admin of another tenant cannot revoke the key", K.revokeKey(ks, victim.key.key_id, { now, actor: "usr_other", isKeyAdmin }).code === "not_found");
check("…nor rotate it (expiry not shortened)", K.rotateKey(ks, victim.key.key_id, { now, random, pepper: PEPPER, actor: "usr_other", overlap_ms: 0, isKeyAdmin }).code === "not_found" && JSON.stringify(ks.keys.get(victim.key.key_id)) === before);
check("another tenant's key id answers like a nonexistent one", K.revokeKey(ks, "key_doesnotexist", { now, actor: "usr_other", isKeyAdmin }).code === K.revokeKey(ks, victim.key.key_id, { now, actor: "usr_other", isKeyAdmin }).code);
check("without an isKeyAdmin callback nothing can be revoked or rotated", K.revokeKey(ks, victim.key.key_id, { now, actor: "usr_admin" }).code === "not_found" && auth(victim.raw).ok);
check("a throwing membership check refuses", K.revokeKey(ks, victim.key.key_id, { now, actor: "usr_admin", isKeyAdmin: () => { throw new Error("down"); } }).code === "not_found");

console.log("rotation overlap, expiry and permission loss");
const rot = K.rotateKey(ks, c1.key.key_id, { now, random, pepper: PEPPER, actor: "usr_admin", overlap_ms: H, isKeyAdmin });
check("rotation returns a new key once", rot.ok && rot.raw !== c1.raw && rot.display_once, rot);
check("both keys work during the overlap", auth(c1.raw, now + 30 * 60_000).ok && auth(rot.raw, now + 30 * 60_000).ok);
check("the old key stops at the end of the overlap", auth(c1.raw, now + H).code === "expired" && auth(rot.raw, now + H).ok);
check("an overlap longer than 7 days is refused", K.rotateKey(ks, rot.key.key_id, { now, random, pepper: PEPPER, actor: "usr_admin", overlap_ms: 8 * DAY, isKeyAdmin }).code === "invalid_overlap");
check("a rotated key cannot be rotated again", K.rotateKey(ks, c1.key.key_id, { now, random, pepper: PEPPER, actor: "usr_admin", overlap_ms: 0, isKeyAdmin }).code === "already_rotated");
check("a key past expires_at is refused", auth(rot.raw, now + 31 * DAY).code === "expired");
members.delete("tn_a:usr_admin");
check("when the creator leaves the tenant, the key stops working", auth(rot.raw).code === "permission_lost");
check("…and the resolver returns null for it", (await resolver()(bearer(rot.raw), ENV)) === null);
members.add("tn_a:usr_admin");
check("a malformed bearer is refused before any lookup", auth("dfs_sbx_short").code === "unauthenticated");

console.log("no real credential in examples or diagnostics");
const docFiles = readdirSync(new URL("../docs/api/v2/", import.meta.url)).map((f) => readFileSync(new URL(`../docs/api/v2/${f}`, import.meta.url), "utf8"));
check("docs/api/v2 contains no credential-shaped string", docFiles.every((t) => K.findCredentials(t).length === 0), docFiles.map((t) => K.findCredentials(t)));
check("the scanner finds a real-shaped key in a diagnostic line", K.findCredentials(`GET /v2 auth=${c1.raw}`).length === 1);
check("the scanner ignores placeholders", K.findCredentials("Bearer dfs_sbx_<your sandbox key>").length === 0);
const errRes = await (await fetchVia(deps())(bearer(c2.raw))).text();
check("an error response never echoes the presented key", !errRes.includes(c2.raw) && errRes.includes("not_authenticated"), errRes);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
