// #798 scoped developer keys, quota and the sandbox walk-through. Synthetic only.
import * as K from "../worker/lib/dev-keys.js";
import * as V from "../worker/lib/ratings-v2.js";
import { ratingsClient } from "../docs/api/v2/client.mjs";
import { buildStore, T0 } from "./fixtures/distribution/store.mjs";
import { readFileSync, readdirSync } from "node:fs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const H = 3600_000, DAY = 24 * H;
const PEPPER = "fixture-pepper-not-a-secret";
let seq = 0;
const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);
const members = new Set(["ten_fixture_a:usr_dev"]);
const isKeyAdmin = (tenant, user) => members.has(`${tenant}:${user}`);   // fixture directory: members are key admins
const isActiveMember = (t, u) => members.has(`${t}:${u}`);
const ks = K.emptyKeyStore();
const now = T0 + 2 * H;
const req = (o = {}) => ({ tenant: "ten_fixture_a", env: "sandbox", scopes: ["ratings:read", "evidence:read", "stress:run"], books: ["book_north"],
  tenantBooks: ["book_north", "book_south"], expires_at: now + 30 * DAY, label: "fixture integration", created_by: "usr_dev", ...o });
const auth = (raw, t = now) => K.authenticate(ks, raw, { now: t, pepper: PEPPER, isActiveMember });

console.log("issue, cancel, display once");
const d0 = K.draftKey(ks, req(), { now, random });
check("a draft previews scopes, books and expiry", d0.ok && d0.preview.books.join() === "book_north", d0);
check("only the creator can manage the pending draft", !K.cancelDraft(ks, d0.draft_id, { actor: "usr_other" }).cancelled
  && K.confirmKey(ks, d0.draft_id, { now, random, pepper: PEPPER, actor: "usr_other" }).code === "not_draft_owner", null);
K.cancelDraft(ks, d0.draft_id, { actor: "usr_dev" });
check("cancelling creation leaves no key and no draft", ks.keys.size === 0 && ks.drafts.size === 0, null);
check("confirming a cancelled draft fails", K.confirmKey(ks, d0.draft_id, { now, random, pepper: PEPPER, actor: "usr_dev" }).code === "no_draft", null);
const d1 = K.draftKey(ks, req(), { now, random });
const c1 = K.confirmKey(ks, d1.draft_id, { now, random, pepper: PEPPER, actor: "usr_dev" });
check("the raw key is returned once with a sandbox prefix", c1.ok && c1.display_once && /^dfs_sbx_[0-9a-f]{40}$/.test(c1.raw), c1);
const stored = JSON.stringify([...ks.keys.values(), ks.audit, c1.key]);
check("the store, audit log and metadata hold no raw key", !stored.includes(c1.raw) && K.findCredentials(stored).length === 0, null);
check("metadata is redacted (no hash, no secret)", !("hash" in c1.key) && c1.key.prefix.length < 14, c1.key);
check("an expired draft cannot be confirmed", (() => { const d = K.draftKey(ks, req(), { now, random }); return K.confirmKey(ks, d.draft_id, { now: now + K.DRAFT_TTL_MS + 1, random, pepper: PEPPER, actor: "usr_dev" }).code === "draft_expired"; })(), null);
const shortDraft = K.draftKey(ks, req({ expires_at: now + 1000 }), { now, random });
check("a draft cannot issue a credential at its requested expiry",
  K.confirmKey(ks, shortDraft.draft_id, { now: now + 1000, random, pepper: PEPPER, actor: "usr_dev" }).code === "draft_expired", null);
check("production key without approval is refused", K.draftKey(ks, req({ env: "production" }), { now, random }).code === "production_needs_approval", null);
check("a book outside the tenant is refused", K.draftKey(ks, req({ books: ["book_east"] }), { now, random }).code === "book_not_in_tenant", null);
check("an unknown scope is refused", K.draftKey(ks, req({ scopes: ["ratings:write"] }), { now, random }).code === "invalid_scope", null);
check("expiry beyond one year is refused", K.draftKey(ks, req({ expires_at: now + 400 * DAY }), { now, random }).code === "invalid_expiry", null);
check("server pepper is required (Cloudflare secret binding)", (() => { try { K.authenticate(ks, c1.raw, { now, isActiveMember }); return false; } catch { return true; } })(), null);

console.log("walk-through: fixture call and evidence lookup");
const { S, EX104, store } = buildStore();
const counter = { m: new Map(), lost: false,
  increment(k, d) { if (this.lost) throw new Error("lost"); const x = (this.m.get(k + d) || 0) + 1; this.m.set(k + d, x); return x; },
  read(k, d) { if (this.lost) throw new Error("lost"); return this.m.has(k + d) ? this.m.get(k + d) : null; } };
const deps = (limit = 1000, t = now) => ({ store, ctxFor: (r) => {
  const raw = (r.headers.get("authorization") || "").replace(/^Bearer /, "");
  const a = auth(raw, t);
  return { auth: a.ok ? a.auth : null, quota: K.quotaFor(counter, { limitPerDay: limit }), now: t };
} });
const fetchVia = (d) => (request) => V.routeV2(request, d);
const client = ratingsClient({ base: "https://sandbox.invalid", key: c1.raw, fetchImpl: fetchVia(deps()), sleep: async () => {} });
const r1 = await client.rating("asset", S.asset);
check("step 1: the copyable client reads a fixture rating", r1.kind === "value" && r1.value === "68.25" && r1.as_of && r1.coverage.assessed === "50", r1);
const e1 = await client.evidence(r1.evidence);
check("step 2: it follows the evidence pointer", e1.kind === "evidence" && e1.id === "ev_00000000000000a2", e1);
const missing = await client.rating("protocol", S.protocol);
check("missing value: the client shows the reason, not a number", missing.kind === "no_value" && missing.reason === "insufficient", missing);
const staleStore = buildStore({ checkedAt: T0 - 5 * H }).store;
const staleClient = ratingsClient({ base: "https://sandbox.invalid", key: c1.raw, sleep: async () => {},
  fetchImpl: (r) => V.routeV2(r, { ...deps(), store: staleStore }) });
const sr = await staleClient.rating("asset", S.asset);
check("stale status: the client retries once, then reports stale with retry-after", sr.kind === "no_value" && sr.reason === "stale" && sr.retry_after_s > 0, sr);
const sx = await client.stress(S.position, "-15");
check("stress through the client: 1.0625 with assumptions", sx.value === "1.0625" && sx.assumptions.length > 0, sx);

console.log("revocation and quota on every endpoint");
const endpoints = [
  (c) => c.rating("asset", S.asset), (c) => c.evidence(EX104), (c) => c.stress(S.position, "-15"),
];
const d2 = K.draftKey(ks, req(), { now, random });
const c2 = K.confirmKey(ks, d2.draft_id, { now, random, pepper: PEPPER, actor: "usr_dev" });
K.revokeKey(ks, c2.key.key_id, { now, actor: "usr_dev", isKeyAdmin });
const revoked = ratingsClient({ base: "https://sandbox.invalid", key: c2.raw, fetchImpl: fetchVia(deps()), sleep: async () => {} });
const rv = await Promise.all(endpoints.map((f) => f(revoked)));
check("a revoked key is refused immediately on all three endpoints", rv.every((x) => x.reason === "unauthenticated"), rv);
check("authenticate names the reason internally", auth(c2.raw).code === "revoked", null);
const d3 = K.draftKey(ks, req(), { now, random });
const c3 = K.confirmKey(ks, d3.draft_id, { now, random, pepper: PEPPER, actor: "usr_dev" });
// The limit is the customer's, so the calls of the walk-through above count too (#798).
const usedBefore = K.usageSeries(counter, c3.key.quota_id, ["2026-12-15"])[0].requests;
check("the calls made with the first key already count for the second", usedBefore > 0 && c3.key.quota_id === c1.key.quota_id, usedBefore);
const tight = ratingsClient({ base: "https://sandbox.invalid", key: c3.raw, fetchImpl: fetchVia(deps(usedBefore + 3)), maxRetries: 0 });
const first = await Promise.all(endpoints.map((f) => f(tight)));
const after = await Promise.all(endpoints.map((f) => f(tight)));
check("three calls fit the three that are left, across endpoints", first.every((x) => x.kind !== "no_value"), first);
check("the fourth call on any endpoint is refused with quota + retry", after.every((x) => x.reason === "quota" && x.retry_after_s > 0), after);
counter.lost = true;
const lostR = await Promise.all(endpoints.map((f) => f(ratingsClient({ base: "https://sandbox.invalid", key: c1.raw, fetchImpl: fetchVia(deps()), maxRetries: 0 }))));
check("a lost counter fails closed on every endpoint", lostR.every((x) => x.reason === "quota_unavailable"), lostR);
const series = K.usageSeries(counter, c3.key.quota_id, ["2026-12-15"]);
check("usage chart with a lost counter shows unknown, not zero", series[0].requests === null && series[0].reason === "counter_unavailable", series);
counter.lost = false;
check("a day with no record is null with reason not_recorded", K.usageSeries(counter, c3.key.quota_id, ["2026-12-01"])[0].reason === "not_recorded", null);

console.log("rotate and revoke need a key admin of the key's own tenant (S12 criterion 23)");
{
  const dx = K.draftKey(ks, req(), { now, random });
  const cx = K.confirmKey(ks, dx.draft_id, { now, random, pepper: PEPPER, actor: "usr_dev" });
  const missing = K.revokeKey(ks, "key_does_not_exist", { now, actor: "usr_other", isKeyAdmin });
  const foreign = K.revokeKey(ks, cx.key.key_id, { now, actor: "usr_other", isKeyAdmin });
  check("another tenant's member cannot revoke this key; the answer equals a nonexistent key's", foreign.ok === false && foreign.code === "not_found" && JSON.stringify(foreign) === JSON.stringify(missing) && auth(cx.raw).ok, foreign);
  check("another tenant's member cannot rotate this key (not_found), and the key's expiry is untouched",
    K.rotateKey(ks, cx.key.key_id, { now, random, pepper: PEPPER, actor: "usr_other", isKeyAdmin, overlap_ms: 0 }).code === "not_found" && !ks.keys.get(cx.key.key_id).rotated_to && auth(cx.raw).ok, null);
  check("without an isKeyAdmin callback nobody may rotate or revoke (no default allow)",
    K.revokeKey(ks, cx.key.key_id, { now, actor: "usr_dev" }).code === "not_found" && K.rotateKey(ks, cx.key.key_id, { now, random, pepper: PEPPER, actor: "usr_dev", overlap_ms: 0 }).code === "not_found" && auth(cx.raw).ok, null);
  check("a throwing isKeyAdmin callback refuses", K.revokeKey(ks, cx.key.key_id, { now, actor: "usr_dev", isKeyAdmin: () => { throw new Error("directory down"); } }).code === "not_found" && auth(cx.raw).ok, null);
  check("the key's own tenant admin can revoke it", K.revokeKey(ks, cx.key.key_id, { now, actor: "usr_dev", isKeyAdmin }).ok && auth(cx.raw).code === "revoked", null);
}

console.log("rotation overlap, expiry and permission loss");
const rot = K.rotateKey(ks, c1.key.key_id, { now, random, pepper: PEPPER, actor: "usr_dev", isKeyAdmin, overlap_ms: H });
check("rotation returns a new key once", rot.ok && rot.raw !== c1.raw && rot.display_once, rot);
check("both keys work during the overlap", auth(c1.raw, now + 30 * 60_000).ok && auth(rot.raw, now + 30 * 60_000).ok, null);
check("the old key stops at the end of the overlap", auth(c1.raw, now + H).code === "expired" && auth(rot.raw, now + H).ok, null);
check("an overlap longer than 7 days is refused", K.rotateKey(ks, rot.key.key_id, { now, random, pepper: PEPPER, actor: "usr_dev", isKeyAdmin, overlap_ms: 8 * DAY }).code === "invalid_overlap", null);
check("a rotated key cannot be rotated again", K.rotateKey(ks, c1.key.key_id, { now, random, pepper: PEPPER, actor: "usr_dev", isKeyAdmin, overlap_ms: 0 }).code === "already_rotated", null);
check("a key past expires_at is refused", auth(rot.raw, now + 31 * DAY).code === "expired", null);
members.delete("ten_fixture_a:usr_dev");
check("when the creator leaves the tenant, the key stops working", auth(rot.raw).code === "permission_lost", null);
members.add("ten_fixture_a:usr_dev");
check("a malformed bearer is refused before any lookup", auth("dfs_sbx_short").code === "unauthenticated", null);

console.log("no real credential in examples or diagnostics");
const docFiles = readdirSync(new URL("../docs/api/v2/", import.meta.url)).map((f) => readFileSync(new URL(`../docs/api/v2/${f}`, import.meta.url), "utf8"));
check("docs/api/v2 contains no credential-shaped string", docFiles.every((t) => K.findCredentials(t).length === 0), docFiles.map((t) => K.findCredentials(t)));
check("the scanner finds a real-shaped key in a diagnostic line", K.findCredentials(`GET /v2 auth=${c1.raw}`).length === 1, null);
check("the scanner ignores placeholders", K.findCredentials("Bearer dfs_sbx_<your sandbox key>").length === 0, null);
const errRes = await (await V.routeV2(new Request("https://sandbox.invalid/v2/ratings/asset/" + S.asset, { headers: { authorization: `Bearer ${c2.raw}` } }), deps())).text();
check("an error response never echoes the presented key", !errRes.includes(c2.raw), null);

console.log("the sandbox page (scripts/developer-sandbox, /developers/sandbox/)");
{
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { catalogHtml, sandboxFiles } = await import("../scripts/developer-sandbox/page.mjs");
  const { build } = await import("../scripts/build-site.mjs");
  const api = JSON.parse(fs.readFileSync("docs/api/v2/openapi.json", "utf8"));
  const files = Object.fromEntries((await sandboxFiles()).map(([name, , body]) => [name, body])), page = files["index.html"];
  const ops = Object.entries(api.paths).flatMap(([p, m]) => Object.keys(m).map((k) => `${k.toUpperCase()} ${p}`));
  check("every operation of the API document is in the catalog, with its scope", ops.length === 3 && ops.every((o) => page.includes(o)) && V.SCOPES.every((s) => page.includes(`<code>${s}</code>`)), ops);
  const extra = structuredClone(api); extra.paths["/v2/new"] = { get: { operationId: "getNew", summary: "x", responses: {} } };
  check("an operation nobody gave a scope stops the build", (() => { try { catalogHtml(extra); return false; } catch (e) { return /getNew/.test(e.message); } })());
  check("the page says the data is invented, fills every part and holds no key", /is invented/.test(page) && !/<!--[A-Z]+-->/.test(page) && page.includes(api.info.version) && Object.values(files).every((f) => !K.findCredentials(f).length));
  check("the page is not offered to search engines", page.includes('content="noindex, nofollow"'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-site-")), on = path.join(tmp, "on.yml");
  fs.writeFileSync(on, "developer_sandbox: true\n");
  await build({ out: path.join(tmp, "off"), config: "_config.yml", target: "worker" });
  await build({ out: path.join(tmp, "on"), config: `_config.yml,${on}`, target: "worker" });
  check("off by default: the site has no /developers/", !fs.existsSync(path.join(tmp, "off/developers")));
  check("switched on, the site has exactly the three files", fs.readdirSync(path.join(tmp, "on/developers/sandbox")).sort().join() === "index.html,sandbox.css,sandbox.js" && fs.readFileSync(path.join(tmp, "on/developers/sandbox/index.html"), "utf8") === page);
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
