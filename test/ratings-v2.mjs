// #797 proposed /v2 ratings, evidence and stress. Synthetic fixtures only.
import * as V from "../worker/lib/ratings-v2.js";
import { buildStore, quotaCounter, AUTH_A, T0 } from "./fixtures/distribution/store.mjs";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const H = 3600_000;
const { S, EX104, store } = buildStore();
const ctx = (o = {}) => ({ auth: AUTH_A, quota: quotaCounter(), now: T0 + 2 * H, ...o });

console.log("four kinds");
const asset = V.getRating(ctx(), store, { kind: "asset", subject: S.asset });
check("asset: approved, decimal string, scale and direction", asset.ok && asset.body.status === "approved" && asset.body.rating.value === "68.25" && asset.body.rating.scale === "0-100" && asset.body.rating.direction === "higher_is_safer", asset.body);
check("unavailable component stays null with its reason (never 0)", asset.body.components.find((c) => c.name === "governance").value === null && asset.body.components.find((c) => c.name === "governance").reason === "not-recorded", asset.body.components);
check("assessed denominator and reason codes are returned", asset.body.assessed_denominator.assessed === "50" && asset.body.reason_codes.includes("component_unavailable"), asset.body);
check("timing carries block, deployment, publication, UTC as_of", asset.body.timing.block === 24000000 && asset.body.timing.deployment && asset.body.timing.as_of.endsWith("Z"), asset.body.timing);
check("method, source, evidence pointer and digest", asset.body.method.version === "2.0" && asset.body.source[0].id === "src_fixture_chain" && asset.body.evidence.id === "ev_00000000000000a2" && /^sha256:/.test(asset.body.digest), asset.body);
const proto = V.getRating(ctx(), store, { kind: "protocol", subject: S.protocol });
check("protocol: unavailable rating has value null, a reason, and no number anywhere", proto.ok && proto.body.status === "unavailable" && proto.body.rating.value === null && proto.body.rating.value_reason === "insufficient", proto.body);
const wallet = V.getRating(ctx(), store, { kind: "wallet", subject: S.wallet });
check("wallet in a granted book: approved with partial denominator", wallet.ok && wallet.body.rating.value === "55" && wallet.body.assessed_denominator.total === "12500", wallet.body);
const pos = V.getRating(ctx(), store, { kind: "position", subject: S.position });
check("position: current revision rev-p01-2 with EX-104", pos.ok && pos.body.revision.id === "rev-p01-2" && pos.body.evidence.id === EX104, pos.body);
check("a store row marked unavailable never yields a value even if one is stored", (() => {
  const s2 = buildStore().store; s2.ratings.get(S.protocol)[0].value = "99";
  const r = V.getRating(ctx(), s2, { kind: "protocol", subject: S.protocol });
  return r.ok && r.body.rating.value === null;
})(), null);

console.log("refusals");
check("no key → 401", V.getRating(ctx({ auth: null }), store, { kind: "asset", subject: S.asset }).http === 401, null);
check("unsupported kind → 422", V.getRating(ctx(), store, { kind: "nft", subject: S.asset }).code === "unsupported_kind", null);
check("raw address instead of opaque id → 422", V.getRating(ctx(), store, { kind: "wallet", subject: "0x" + "ab".repeat(20) }).code === "invalid_subject", null);
check("kind mismatch → 404", V.getRating(ctx(), store, { kind: "wallet", subject: S.asset }).code === "not_found", null);
const denied = V.getRating(ctx(), store, { kind: "position", subject: S.otherBookPosition });
check("same tenant, book not granted → 403 denied_book with no payload", denied.http === 403 && denied.code === "denied_book" && denied.body === undefined, denied);
check("another tenant's subject → 404 (no existence oracle)", V.getRating(ctx(), store, { kind: "wallet", subject: S.otherTenantWallet }).code === "not_found", null);
check("missing scope → 403", V.getRating(ctx({ auth: { ...AUTH_A, scopes: ["stress:run"] } }), store, { kind: "asset", subject: S.asset }).code === "missing_scope", null);
check("sandbox key on production data → 403 wrong_environment", V.getRating(ctx(), buildStore({ environment: "production" }).store, { kind: "asset", subject: S.asset }).code === "wrong_environment", null);
const q = quotaCounter({ limit: 1 });
V.getRating(ctx({ quota: q }), store, { kind: "asset", subject: S.asset });
const over = V.getRating(ctx({ quota: q }), store, { kind: "asset", subject: S.asset });
check("quota exhausted → 429 with retry", over.http === 429 && over.retry_after_s === 60, over);
const qd = quotaCounter({ limit: 5 });
V.getRating(ctx({ quota: qd }), store, { kind: "position", subject: S.otherBookPosition });
check("a denied read is not counted against quota", (qd.used.get(AUTH_A.key_id) || 0) === 0, [...qd.used]);
const lost = V.getRating(ctx({ quota: quotaCounter({ lost: true }) }), store, { kind: "asset", subject: S.asset });
check("lost counter → 503 quota_unavailable, nothing served", lost.http === 503 && lost.code === "quota_unavailable" && !lost.body, lost);
const stale = V.getRating(ctx(), buildStore({ checkedAt: T0 - H }).store, { kind: "asset", subject: S.asset });
check("publication authority older than 15 min → 503 stale with retry", stale.http === 503 && stale.code === "stale" && stale.retry_after_s > 0, stale);
check("future as_of → 422", V.getRating(ctx(), store, { kind: "asset", subject: S.asset, as_of: "2027-01-01T00:00:00Z" }).code === "invalid_as_of", null);
check("non-UTC as_of → 422", V.getRating(ctx(), store, { kind: "asset", subject: S.asset, as_of: "2026-12-14T00:00:00+02:00" }).code === "invalid_as_of", null);
check("calendar dates that roll over → 422", V.getRating(ctx(), store, { kind: "asset", subject: S.asset, as_of: "2026-02-30T00:00:00Z" }).code === "invalid_as_of", null);

console.log("history and supersession");
const hist = V.getRating(ctx(), store, { kind: "asset", subject: S.asset, as_of: new Date(T0 - 30 * H).toISOString() });
check("historical as_of returns the revision in force then", hist.ok && hist.body.revision.id === "rev-a-1" && hist.body.rating.value === "71.5", hist.body);
check("the historical response names its successor", hist.body.revision.superseded_by === "rev-a-2" && hist.body.revision.superseded_at, hist.body.revision);
check("as_of before any publication → 404 no_revision_at_as_of", V.getRating(ctx(), store, { kind: "asset", subject: S.asset, as_of: "2026-01-01T00:00:00Z" }).code === "no_revision_at_as_of", null);
check("the same as_of gives the same digest", V.getRating(ctx(), store, { kind: "asset", subject: S.asset, as_of: new Date(T0 - 30 * H).toISOString() }).body.digest === hist.body.digest, null);

console.log("evidence");
const e = V.getEvidence(ctx(), store, { id: EX104 });
check("EX-104 evidence: block, final, inputs, exclusions, digest", e.ok && e.body.block === 24000000 && e.body.final && e.body.inputs.length === 3 && e.body.exclusions.length === 2 && /^sha256:/.test(e.body.digest), e.body);
check("evidence from another book → 403", V.getEvidence(ctx(), store, { id: "ev_00000000000000d1" }).code === "denied_book", null);
check("non-final evidence → 409", V.getEvidence(ctx(), store, { id: "ev_00000000000000e1" }).code === "not_final", null);
check("evidence without evidence:read → 403", V.getEvidence(ctx({ auth: { ...AUTH_A, scopes: ["ratings:read"] } }), store, { id: EX104 }).code === "missing_scope", null);
check("a rating pointing to another book's evidence is refused", V.getRating(ctx(), store, { kind: "position", subject: S.leakyPosition }).code === "cross_book_evidence", null);
check("a rating backed by non-final evidence is withheld", V.getRating(ctx(), store, { kind: "position", subject: S.unfinalPosition }).code === "not_final", null);

console.log("stress (EX-104)");
const st = V.postStress(ctx(), store, { position: S.position, shock_pct: "-15" });
check("−15% on P-01 → HF 1.0625 (baseline 1.25)", st.ok && st.body.health_factor.value === "1.0625" && st.body.baseline.value === "1.25", st.body);
check("assumptions, inputs, exclusions, block and evidence are attached", st.body.assumptions.length >= 4 && st.body.inputs.debt_usd === "8000" && st.body.excluded.length === 2 && st.body.timing.block === 24000000 && st.body.evidence.id === EX104, st.body);
check("parity with report revision rev-p01-2 holds", st.body.parity.match === true && st.body.parity.report_revision === "rev-p01-2" && st.body.parity.report_value === "1.0625", st.body.parity);
check("−20% → 1 and −25% → 0.9375", V.postStress(ctx(), store, { position: S.position, shock_pct: "-20" }).body.health_factor.value === "1" && V.postStress(ctx(), store, { position: S.position, shock_pct: "-25" }).body.health_factor.value === "0.9375", null);
const s2 = buildStore().store; s2.reports.get("rev-p01-2").stress["-15"] = "1.07";
check("a report that disagrees → 503 parity_failed, no number", V.postStress(ctx(), s2, { position: S.position, shock_pct: "-15" }).code === "parity_failed", null);
check("cross-book evidence refused", V.postStress(ctx(), store, { position: S.leakyPosition, shock_pct: "-15" }).code === "cross_book_evidence", null);
check("missing finality refused", V.postStress(ctx(), store, { position: S.unfinalPosition, shock_pct: "-15" }).code === "not_final", null);
check("ungranted book refused", V.postStress(ctx(), store, { position: S.otherBookPosition, shock_pct: "-15" }).code === "denied_book", null);
check("shock below −95% → 422", V.postStress(ctx(), store, { position: S.position, shock_pct: "-96" }).code === "shock_out_of_bounds", null);
check("positive shock → 422", V.postStress(ctx(), store, { position: S.position, shock_pct: "5" }).code === "shock_out_of_bounds", null);
check("number instead of decimal string → 422", V.postStress(ctx(), store, { position: S.position, shock_pct: -15 }).code === "invalid_body", null);
check("a list of positions (bulk) → 422", V.postStress(ctx(), store, { positions: [S.position], shock_pct: "-15" }).code === "invalid_body", null);
check("stress on an asset → 422 unsupported_kind", V.postStress(ctx(), store, { position: S.asset, shock_pct: "-15" }).code === "unsupported_kind", null);
check("stress checks book access before reporting the subject kind",
  V.postStress(ctx({ auth: { ...AUTH_A, books: [] } }), store, { position: S.wallet, shock_pct: "-15" }).code === "denied_book", null);

console.log("no passthrough, no private caching");
const all = JSON.stringify([asset.body, wallet.body, pos.body, e.body, st.body]);
check("raw upstream bodies, nested source fields and private notes never appear", !/raw_upstream|upstream bytes|private note|"secret"/.test(all), null);
check("licensed fields become null with reason licence", (() => {
  const r = V.getRating(ctx({ rights: () => ["source", "components.liquidity"] }), store, { kind: "asset", subject: S.asset });
  return r.body.source === null && r.body.source_reason === "licence" && r.body.components[0].value === null && r.body.components[0].reason === "licence";
})(), null);
const res = V.toResponse(asset);
check("every response is no-store with a version, and links to no page while the /v2 rules are not published", res.headers.get("cache-control") === "no-store" && res.headers.get("x-api-version") === V.API_VERSION && res.headers.get("link") === null, [...res.headers]);
const r429 = V.toResponse(over);
check("429 carries Retry-After", r429.status === 429 && r429.headers.get("retry-after") === "60", null);
const errBody = await V.toResponse(denied).json();
check("an error body has a code and message only", Object.keys(errBody).sort().join() === "api_version,error" && errBody.error.code === "denied_book", errBody);

console.log("HTTP adapter");
const deps = { store, ctxFor: () => ctx() };
const g = await V.routeV2(new Request(`https://fixture.invalid/v2/ratings/asset/${S.asset}`), deps);
check("GET /v2/ratings/asset/{id} → 200", g.status === 200 && (await g.json()).rating.value === "68.25", null);
const p = await V.routeV2(new Request("https://fixture.invalid/v2/stress", { method: "POST", body: JSON.stringify({ position: S.position, shock_pct: "-15" }) }), deps);
check("POST /v2/stress → 200 with 1.0625", p.status === 200 && (await p.json()).health_factor.value === "1.0625", null);
const big = await V.routeV2(new Request("https://fixture.invalid/v2/stress", { method: "POST", body: "x".repeat(5000) }), deps);
check("oversize body → 422", big.status === 422, big.status);
let cancelled = false;
const oversizedStream = new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode("é".repeat(1100)));
  },
  cancel() { cancelled = true; },
});
const streamed = await V.routeV2(new Request("https://fixture.invalid/v2/stress", {
  method: "POST", body: oversizedStream, duplex: "half",
}), deps);
check("a streamed body over the byte limit is refused and cancelled", streamed.status === 422 && cancelled, streamed.status);

console.log("legacy routes keep their meaning");
const idx = readFileSync(new URL("../worker/index.js", import.meta.url), "utf8");
check("worker/index.js reaches /v2 only through the handler that is off by default", (idx.match(/["'`]\/v2\//g) || []).length === 1 && /handleRatingsV2/.test(idx), null);
check("no configuration in the repository turns /v2 on", !/RATINGS_V2_ENABLED/.test(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")), null);
const src = readFileSync(new URL("../worker/lib/ratings-v2.js", import.meta.url), "utf8");
check("v2 imports no legacy score scale module", !/score\.js|bands\.js|wallet-score/.test(src), null);
const spec = JSON.parse(readFileSync(new URL("../docs/api/v2/openapi.json", import.meta.url), "utf8"));
check("OpenAPI lists exactly the three proposed operations", Object.keys(spec.paths).sort().join() === "/v2/evidence/{id},/v2/ratings/{kind}/{subject},/v2/stress", Object.keys(spec.paths));
check("OpenAPI kind enum matches RATING_KINDS", JSON.stringify(spec.components.parameters.kind.schema.enum) === JSON.stringify(V.RATING_KINDS), null);
check("OpenAPI error codes match the module", JSON.stringify(Object.keys(spec.components.schemas.Error.properties.error.properties.code.enum ? Object.fromEntries(spec.components.schemas.Error.properties.error.properties.code.enum.map((c) => [c, 1])) : {}).sort()) === JSON.stringify(Object.keys(V.ERRORS).sort()), null);
check("the stress example in the spec is the computed response", spec.paths["/v2/stress"].post.responses["200"].content["application/json"].example.health_factor.value === st.body.health_factor.value, null);

const gen = spawnSync(process.execPath, [new URL("../scripts/v2-openapi.mjs", import.meta.url).pathname, "--check"], { encoding: "utf8" });
check("docs/api/v2/openapi.json is regenerated from the code (--check)", gen.status === 0, gen.stderr);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
