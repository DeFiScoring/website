/**
 * worker/handlers/portfolio-v1.js — private portfolio routes (#847, #1024).
 *
 *   GET    /api/v1/portfolios
 *   POST   /api/v1/portfolios                              { name, base_currency? }
 *   GET    /api/v1/portfolios/{id}
 *   DELETE /api/v1/portfolios/{id}
 *   GET    /api/v1/portfolios/{id}/members                 ?at=  ETag: version
 *   POST   /api/v1/portfolios/{id}/members                 If-Match: version
 *   POST   /api/v1/portfolios/{id}/members/revert          If-Match: version
 *   POST   /api/v1/portfolios/{id}/imports                 a preview; writes no holding
 *   GET    /api/v1/portfolios/{id}/imports/{run_id}
 *   DELETE /api/v1/portfolios/{id}/imports/{run_id}        discard the preview
 *   POST   /api/v1/portfolios/{id}/imports/{run_id}/confirm
 *   GET    /api/v1/portfolios/{id}/snapshots
 *   POST   /api/v1/portfolios/{id}/snapshots               202 { job_id }
 *   GET    /api/v1/portfolios/{id}/snapshots/{job_id}      ?view=&audience=
 *   GET    /api/v1/portfolio-capacity
 *   POST   /api/v1/portfolio-capacity                      { selection: [address] }
 *
 * Dispatched by handleV1 only when PORTFOLIO_API_ENABLED is "true". Returns
 * null for any other path, so look-through and concentration stay with
 * portfolio-risk-v1.js. Contract: docs/data-contracts/portfolio-v1.md.
 *
 * Every route needs a session, and every read and write is scoped to its user.
 * Another account's portfolio and one that does not exist give the same 404,
 * before any version is compared. No route accepts a balance, a price, an
 * observation, a role or a proof: those fields are refused, not ignored.
 */

import { requireSession } from "../lib/auth.js";
import { CHAINS } from "../lib/chains.js";
import { D1PortfolioStore } from "../lib/portfolio-store-d1.js";
import { D1MembershipStore, carriesSecretMaterial, heldMembers } from "../lib/membership-store-d1.js";
import { D1PortfolioViewStore } from "../lib/portfolio-view-store-d1.js";
import { D1SharedObservationStore } from "../lib/shared-observation-store-d1.js";
import { canonicalAccount } from "../lib/portfolio-membership.js";
import { applyPlanToPortfolios } from "../lib/plan-membership-sync.js";
import { accountWallets, walletOf } from "../lib/wallet-capacity.js";
import { prefetchAssetResolver } from "../lib/asset-registry-resolver.js";
import { parseImportFile } from "../lib/portfolio-import.js";
import { MAX_EXCLUDED, snapshotReport } from "../lib/pro/snapshot-report.js";

const P = "/api/v1/portfolios";
export const CAPACITY_PATH = "/api/v1/portfolio-capacity";
export const PORTFOLIO_ROUTES = Object.freeze([
  { method: "GET", path: P, issue: 847 },
  { method: "POST", path: P, issue: 847 },
  { method: "GET", path: `${P}/{id}`, issue: 847 },
  { method: "DELETE", path: `${P}/{id}`, issue: 847 },
  { method: "GET", path: `${P}/{id}/members`, issue: 847 },
  { method: "POST", path: `${P}/{id}/members`, issue: 847 },
  { method: "POST", path: `${P}/{id}/members/revert`, issue: 847 },
  { method: "POST", path: `${P}/{id}/imports`, issue: 847 },
  { method: "GET", path: `${P}/{id}/imports/{run_id}`, issue: 847 },
  { method: "DELETE", path: `${P}/{id}/imports/{run_id}`, issue: 847 },
  { method: "POST", path: `${P}/{id}/imports/{run_id}/confirm`, issue: 847 },
  { method: "GET", path: `${P}/{id}/snapshots`, issue: 847 },
  { method: "POST", path: `${P}/{id}/snapshots`, issue: 847 },
  { method: "GET", path: `${P}/{id}/snapshots/{job_id}`, issue: 847 },
  { method: "GET", path: `${P}/{id}/snapshots/{job_id}/report`, issue: 871 },
  { method: "GET", path: CAPACITY_PATH, issue: 1024 },
  { method: "POST", path: CAPACITY_PATH, issue: 1024 },
]);

// Service ceilings that bound one account's rows. They are not plan limits:
// no plan limit for portfolios or imports has been decided.
export const CEILINGS = Object.freeze({ portfolios: 50, file_sources: 20, open_previews: 10, events: 2000 });
// One request makes a few registry reads per distinct asset, and D1 bounds the
// queries in one invocation.
export const IMPORT_LIMITS = Object.freeze({ max_bytes: 128 * 1024, max_rows: 200 });
const MAX_BODY = 192 * 1024;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
}
const refuse = (error, http, extra = {}) => json({ ok: false, error, ...extra }, http);
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const iso = (ms) => new Date(ms).toISOString();
const etag = (v) => ({ etag: `"${v}"` });

/** A store's refusal, without its audit line. */
function refused(r) {
  const { ok, error, http, log, ...extra } = r;
  return refuse(error, http ?? 400, extra);
}

async function readBody(request, keys) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) return { error: refuse("payload_too_large", 413) };
  let b;
  try { b = text ? JSON.parse(text) : {}; } catch { return { error: refuse("invalid_json", 400) }; }
  if (!plain(b)) return { error: refuse("invalid_request", 400, { field: "body" }) };
  if (carriesSecretMaterial(b)) return { error: refuse("secret_material_refused", 400) };
  const unknown = Object.keys(b).filter((k) => !keys.includes(k)).sort();
  return unknown.length ? { error: refuse("invalid_request", 400, { field: unknown[0], reason: "unknown_field" }) } : { body: b };
}

/** { version } or { error }: a write names the version it was made against. */
function ifMatch(request) {
  const h = request.headers.get("if-match");
  if (h == null) return { error: refuse("if_match_required", 428, { reason: "send If-Match with the version you read (0 for an empty portfolio)" }) };
  const m = /^(?:W\/)?"?(\d{1,9})"?$/.exec(h.trim());
  return m ? { version: Number(m[1]) } : { error: refuse("invalid_request", 400, { field: "if-match" }) };
}

/** An ISO time with a zone, or null. */
function time(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Which route a path is, or null. Allowed methods are listed with it. */
export function matchPortfolioRoute(pathname) {
  const p = pathname.replace(/\/+$/, "");
  if (p === CAPACITY_PATH) return { route: "capacity", methods: ["GET", "POST"] };
  if (p === P) return { route: "list", methods: ["GET", "POST"] };
  const m = /^\/api\/v1\/portfolios\/([^/]+)(?:\/(members|imports|snapshots)(?:\/([^/]+)(?:\/([^/]+))?)?)?$/.exec(p);
  if (!m) return null;
  const [, id, kind, sub, tail] = m;
  const at = { id };
  if (!kind) return { ...at, route: "one", methods: ["GET", "DELETE"] };
  if (kind === "members") {
    if (!sub) return { ...at, route: "members", methods: ["GET", "POST"] };
    return sub === "revert" && !tail ? { ...at, route: "revert", methods: ["POST"] } : null;
  }
  if (kind === "imports") {
    if (!sub) return { ...at, route: "imports", methods: ["POST"] };
    if (!tail) return { ...at, route: "import", run_id: sub, methods: ["GET", "DELETE"] };
    return tail === "confirm" ? { ...at, route: "confirm", run_id: sub, methods: ["POST"] } : null;
  }
  if (tail) return tail === "report" ? { ...at, route: "snapshot_report", job_id: sub, methods: ["GET"] } : null;
  return sub ? { ...at, route: "snapshot", job_id: sub, methods: ["GET"] } : { ...at, route: "snapshots", methods: ["GET", "POST"] };
}

export async function handlePortfolioV1(request, env, opts = {}) {
  const url = new URL(request.url);
  const r = matchPortfolioRoute(url.pathname);
  if (!r) return null;
  if (!r.methods.includes(request.method)) return json({ ok: false, error: "method_not_allowed" }, 405, { allow: r.methods.join(", ") });
  if (!env?.HEALTH_DB) return refuse("store_unavailable", 503);
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const now = (opts.now || Date.now)(), clock = () => now;
  const db = env.HEALTH_DB;
  const membership = new D1MembershipStore(db, { clock });
  const c = {
    request, url, db, now, clock, ...r, user: auth.user.id, primary: auth.user.primary_wallet?.toLowerCase() ?? null,
    membership, ports: new D1PortfolioStore(db, { clock }), views: new D1PortfolioViewStore(db, membership, { clock }),
    shared: new D1SharedObservationStore(db, membership, { clock }),
  };
  return HANDLE[r.route][request.method](c);
}

const portfolioOut = (p) => ({ portfolio_id: p.portfolio_id, name: p.name, base_currency: p.base_currency, created_at: iso(p.created_at) });

/* ---------- portfolios ---------- */

async function list(c) {
  return json({ ok: true, portfolios: (await c.ports.listPortfolios(c.user)).map(portfolioOut) });
}

async function create(c) {
  const { body, error } = await readBody(c.request, ["name", "base_currency"]);
  if (error) return error;
  const r = await c.ports.createPortfolio(c.user, body, { max: CEILINGS.portfolios });
  return r.ok ? json({ ok: true, portfolio: portfolioOut(r.portfolio) }, 201) : refused(r);
}

async function getOne(c) {
  const p = await c.ports.getPortfolio(c.user, c.id);
  return p ? json({ ok: true, portfolio: portfolioOut(p) }) : refuse("not_found", 404);
}

async function remove(c) {
  const r = await c.ports.deletePortfolio(c.user, c.id);
  if (!r.ok) return refused(r);
  await c.shared.sweepJobs();   // wallets no other portfolio holds stop being observed
  return json({ ok: true });
}

/* ---------- members ---------- */

const memberOut = (m) => ({ account_id: m.account_id, source: m.source, purpose: m.purpose, role: m.role,
  included: m.flags.include, monitored: m.flags.monitor && m.source !== "imported", proven: m.flags.proof === true, since: iso(m.effective_at) });
const memberList = (book, at) => heldMembers(book, at).sort((a, b) => (a.account_id < b.account_id ? -1 : 1)).map(memberOut);

async function members(c) {
  const q = c.url.searchParams.get("at");
  const at = q === null ? Infinity : time(q);
  if (at === null) return refuse("invalid_request", 400, { field: "at" });
  const r = await c.membership.loadBook(c.user, c.id);
  if (!r.ok) return refused(r);
  return json({ ok: true, version: r.book.version, at: q === null ? null : iso(at), members: memberList(r.book, at) }, 200, etag(r.book.version));
}

const CHANGE_KEYS = ["op", "chain", "address", "source", "purpose", "include", "monitor", "effective_at"];
const PURPOSES = ["monitor", "report"];

async function change(c) {
  const { body: b, error } = await readBody(c.request, CHANGE_KEYS);
  if (error) return error;
  const v = ifMatch(c.request);
  if (v.error) return v.error;
  const bad = (field, extra = {}) => refuse("invalid_request", 400, { field, ...extra });
  if (!["join", "remove", "relink", "correct"].includes(b.op)) return bad("op");
  const account_id = canonicalAccount(b.chain, b.address);
  if (!account_id) return bad("address", { reason: "a chain and an EVM address are needed" });
  if (b.op !== "remove" && !["linked", "watched", "imported"].includes(b.source)) return bad("source");
  if (b.purpose !== undefined && !PURPOSES.includes(b.purpose)) return bad("purpose");
  for (const k of ["include", "monitor"]) if (b[k] !== undefined && typeof b[k] !== "boolean") return bad(k);
  const effective_at = b.effective_at === undefined ? c.now : time(b.effective_at);
  if (effective_at === null || effective_at > c.now) return bad("effective_at", { reason: "an ISO time, not in the future" });

  const loaded = await c.membership.loadBook(c.user, c.id);
  if (!loaded.ok) return refused(loaded);
  if (loaded.book.version !== v.version) return refuse("stale_version", 409);
  if (loaded.book.version >= CEILINGS.events) return refuse("too_many_changes", 409, { max: CEILINGS.events });
  const last = loaded.book.events.filter((e) => e.account_id === account_id)
    .sort((x, y) => x.effective_at - y.effective_at || x.seq - y.seq).pop();
  const held = !!last && last.op !== "remove";
  if (b.op === "join" && held) return refuse("already_member", 409);
  if (b.op !== "join" && !held) return refuse("not_a_member", 409);
  // A change dated before the account's latest one would be stored and do nothing.
  if (last && effective_at < last.effective_at) return refuse("superseded_by_later_change", 409, { latest: iso(last.effective_at) });

  const r = await c.membership.applyChange(c.user, c.id, {
    op: b.op, account_id, effective_at, known_at: c.now, actor: c.user,
    ...(b.op === "remove" ? {} : {
      source: b.source, purpose: b.purpose ?? last?.purpose ?? "monitor",
      // Taken from the account, never from the request.
      role: walletOf(account_id) === c.primary ? "primary_login" : "member",
      flags: { include: b.include ?? last?.flags.include ?? true, monitor: b.monitor ?? last?.flags.monitor ?? true,
        proof: b.op === "correct" && last?.flags.proof === true },
    }),
  }, { expected_version: v.version });
  return written(c, r);
}

async function revert(c) {
  const { body, error } = await readBody(c.request, ["seq"]);
  if (error) return error;
  const v = ifMatch(c.request);
  if (v.error) return v.error;
  if (!Number.isInteger(body.seq) || body.seq < 1) return refuse("invalid_request", 400, { field: "seq" });
  return written(c, await c.membership.revertChange(c.user, c.id, body.seq, { expected_version: v.version, actor: c.user, effective_at: c.now, known_at: c.now }));
}

/**
 * After a stored change: apply the plan and rebuild the observation index, then
 * answer with the members. Through the plan, never syncBook alone: that would
 * read wallets held back by the plan and drop the portfolio's alert lane.
 */
async function written(c, r) {
  if (!r.ok) return refused(r);
  // The change is stored. If the index cannot follow now, the next change,
  // plan event or snapshot request rebuilds it.
  try {
    const p = await applyPlanToPortfolios(c.db, c.user, { clock: c.clock });
    if (!p.ok && p.error !== "selection_required") console.error("portfolio plan sync refused:", p.error);
  } catch (e) { console.error("portfolio index sync failed:", e?.name || "Error"); }
  const { ok, book } = await c.membership.loadBook(c.user, c.id);
  if (!ok) return refuse("not_found", 404);   // deleted meanwhile
  return json({ ok: true, version: book.version, members: memberList(book) }, 200, etag(book.version));
}

/* ---------- file imports ---------- */

const CHAIN_ID = new Map(CHAINS.map((x) => [x.id, x.chainId]));

async function preview(c) {
  const { body: b, error } = await readBody(c.request, ["source_id", "label", "format", "text"]);
  if (error) return error;
  const bad = (field, extra = {}) => refuse("invalid_request", 400, { field, ...extra });
  if (typeof b.text !== "string") return bad("text");
  if (!["csv", "json"].includes(b.format)) return bad("format");
  if (b.label !== undefined && (typeof b.label !== "string" || b.label.length > 100)) return bad("label");
  if (b.source_id !== undefined && b.label !== undefined) return bad("label", { reason: "the source already has one" });
  if (!(await c.ports.getPortfolio(c.user, c.id))) return refuse("not_found", 404);

  let sources = await c.ports.fileSources(c.user, c.id);
  const waiting = () => sources.reduce((n, s) => n + s.open_previews, 0) >= CEILINGS.open_previews, full = () => b.source_id === undefined && sources.length >= CEILINGS.file_sources;
  // A file that was checked and never imported makes room for the next one.
  if ((waiting() || full()) && await c.ports.dropUnimported(c.user, c.id, b.source_id)) sources = await c.ports.fileSources(c.user, c.id);
  if (b.source_id !== undefined && !sources.some((s) => s.source_id === b.source_id)) return refuse("not_found", 404);
  if (sources.reduce((n, s) => n + s.open_previews, 0) >= CEILINGS.open_previews) return refuse("too_many_open_previews", 409, { max: CEILINGS.open_previews });
  if (b.source_id === undefined && sources.length >= CEILINGS.file_sources) return refuse("too_many_sources", 409, { max: CEILINGS.file_sources });

  const parsed = parseImportFile(b.text, { format: b.format, limits: IMPORT_LIMITS });
  if (!parsed.ok) return refused(parsed);
  const str = (x) => typeof x === "string" && x !== "";
  const resolver = await prefetchAssetResolver(c.db, {
    ids: parsed.rows.map((r) => r.asset_id).filter(str),
    tickers: parsed.rows.filter((r) => !str(r.asset_id) && !str(r.contract)).map((r) => r.symbol).filter(str),
    contracts: parsed.rows.filter((r) => !str(r.asset_id) && str(r.contract) && CHAIN_ID.has(r.chain))
      .map((r) => ({ chain: r.chain, chain_id: CHAIN_ID.get(r.chain), contract: r.contract })),
  });
  if (!resolver.available) return refuse("registry_unavailable", 503);

  let source_id = b.source_id;
  if (source_id === undefined) {
    const s = await c.ports.addSource(c.user, c.id, { type: "file", ref: `file:${parsed.file_sha256.slice(0, 16)}`, label: b.label ?? null });
    if (!s.ok) return refused(s);
    source_id = s.source.id;
  }
  const r = await c.ports.previewImport(c.user, source_id, { text: b.text, format: b.format, resolver, chains: [...CHAIN_ID.keys()], limits: IMPORT_LIMITS });
  if (!r.ok) {
    if (b.source_id === undefined) await c.ports.dropUnusedSource(c.user, source_id);
    return refused(r);
  }
  // Names for the reader; the stored preview keeps the ids only.
  const assets = [...new Set(r.preview.positions.map((p) => p.asset_id).filter(Boolean))].map((id) => ({ asset_id: id, label: resolver.byId(id)?.name ?? resolver.byId(id)?.symbol ?? null }));
  return json({ ok: true, run_id: r.run_id, source_id, status: "preview", preview: r.preview, assets }, 201);
}

async function importRun(c) {
  const r = await c.ports.getImportRun(c.user, c.id, c.run_id);
  if (!r.ok) return refused(r);
  const { created_at, confirmed_at, ...run } = r.run;
  return json({ ok: true, ...run, created_at: iso(created_at), confirmed_at: confirmed_at ? iso(confirmed_at) : null });
}

async function discard(c) {
  const r = await c.ports.getImportRun(c.user, c.id, c.run_id);
  if (!r.ok) return refused(r);
  if (r.run.status === "discarded") return json({ ok: true });
  const d = r.run.status === "preview" ? await c.ports.discardPreview(c.user, c.run_id) : { ok: false };
  return d.ok ? json({ ok: true }) : refuse("invalid_transition", 409, { status: r.run.status });
}

async function confirm(c) {
  const { body, error } = await readBody(c.request, ["choices", "accept_duplicates"]);
  if (error) return error;
  if (body.choices !== undefined && !plain(body.choices)) return refuse("invalid_request", 400, { field: "choices" });
  if (body.accept_duplicates !== undefined && typeof body.accept_duplicates !== "boolean") return refuse("invalid_request", 400, { field: "accept_duplicates" });
  const r = await c.ports.getImportRun(c.user, c.id, c.run_id);
  if (!r.ok) return refused(r);
  const dup = (r.run.preview.warnings ?? []).filter((w) => w.code === "duplicate_asset");
  // Confirming adds the rows together, so it needs its own yes.
  if (r.run.status === "preview" && dup.length && body.accept_duplicates !== true) {
    return refuse("duplicates_unconfirmed", 422, { rows: dup.map((w) => w.rows) });
  }
  const done = await c.ports.confirmImport(c.user, c.run_id, { choices: body.choices ?? {} });
  return done.ok ? json(done) : refused(done);
}

/* ---------- snapshots ---------- */

async function snapshots(c) {
  const r = await c.views.listJobs(c.user, c.id);
  return r.ok ? json(r) : refused(r);
}

async function requestSnapshot(c) {
  const { body, error } = await readBody(c.request, ["cutoff"]);
  if (error) return error;
  let cutoff = body.cutoff === undefined ? Math.floor(c.now / 60_000) * 60_000 : time(body.cutoff);
  if (cutoff === null || cutoff > c.now) return refuse("invalid_request", 400, { field: "cutoff", reason: "an ISO time, not in the future" });
  if (!(await c.ports.getPortfolio(c.user, c.id))) return refuse("not_found", 404);
  const plan = await applyPlanToPortfolios(c.db, c.user, { clock: c.clock });
  if (!plan.ok) return refused(plan);
  if (body.cutoff === undefined) {
    // Without a cutoff: the start of the current minute, so a double click
    // finds the job the first click made, but never before the latest change.
    // A wallet added seconds ago would otherwise be left out.
    const m = await c.membership.loadBook(c.user, c.id);
    if (!m.ok) return refused(m);
    cutoff = Math.max(cutoff, ...m.book.events.map((e) => e.effective_at).filter((t) => t <= c.now));
  }
  const r = await c.views.requestView(c.user, c.id, { cutoff });
  if (!r.ok) return refused(r);
  const v = await c.views.loadView(c.user, c.id, r.job_id);
  if (!v.ok) return refused(v);
  return json(v, v.job.state === "sealed" ? 200 : 202, { location: `${P}/${c.id}/snapshots/${r.job_id}` });
}

async function snapshot(c) {
  const q = c.url.searchParams;
  const r = await c.views.loadView(c.user, c.id, c.job_id, { view_hash: q.get("view"), audience: q.get("audience") ?? "browser" });
  return r.ok ? json(r) : refused(r);
}

/** The snapshot as the start of a personal report (#871). Read only: nothing is stored. */
async function snapshotReportRoute(c) {
  const exclude = [...new Set(c.url.searchParams.getAll("exclude"))];
  if (exclude.length > MAX_EXCLUDED) return refuse("invalid_request", 400, { field: "exclude", max: MAX_EXCLUDED });
  const r = await snapshotReport(c, { exclude });
  return r.ok ? json(r) : refused(r);
}

/* ---------- plan capacity ---------- */

async function capacity(c) {
  const a = await accountWallets(c.db, c.user);
  const { results } = await c.db.prepare("SELECT id FROM portfolios WHERE user_id = ? ORDER BY id").bind(c.user).all();
  const on = { linked: new Set(), watched: new Set() };
  for (const { id } of results) {
    const m = await c.membership.loadBook(c.user, id);
    for (const x of m.ok ? heldMembers(m.book) : []) if (x.flags.monitor) on[x.source]?.add(walletOf(x.account_id));
  }
  const side = (k) => ({ quota_key: a[k].key, used: a[k].used, limit: a[k].limit, over_by: Math.max(0, a[k].used - a[k].limit),
    wallets: a[k].wallets.map((wallet) => ({ wallet, monitored: on[k].has(wallet) })) });
  return json({ ok: true, linked: side("linked"), watched: side("watched"),
    selection_required: a.linked.used > a.linked.limit && on.linked.size > a.linked.limit });
}

async function selectCapacity(c) {
  const { body, error } = await readBody(c.request, ["selection"]);
  if (error) return error;
  const s = body.selection;
  if (!Array.isArray(s) || !s.every((w) => typeof w === "string" && /^0x[0-9a-fA-F]{40}$/.test(w))) return refuse("invalid_request", 400, { field: "selection" });
  const r = await applyPlanToPortfolios(c.db, c.user, { selection: s, clock: c.clock });
  return r.ok ? json(r) : refused(r);
}

const HANDLE = {
  list: { GET: list, POST: create },
  one: { GET: getOne, DELETE: remove },
  members: { GET: members, POST: change },
  revert: { POST: revert },
  imports: { POST: preview },
  import: { GET: importRun, DELETE: discard },
  confirm: { POST: confirm },
  snapshots: { GET: snapshots, POST: requestSnapshot },
  snapshot: { GET: snapshot },
  snapshot_report: { GET: snapshotReportRoute },
  capacity: { GET: capacity, POST: selectCapacity },
};
