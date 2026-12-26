// The production canary, run against the real router.
//
// scripts/smoke.mjs is what decides whether a deploy is reported green, so it
// gets the same treatment as the code it guards: a healthy release must pass
// every check, and each way a release can be wrong must fail the check that
// names it. The ASSETS stub reproduces production's static behaviour,
// including the part that mattered: any path the worker does not route —
// and any METHOD it does not route — falls back to the home page HTML.
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import router from "../functions-src/pages-router.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readWorker } from "../scripts/attest.mjs";
import { runSmoke, summarize, smokeRecord, CHECKS, WWW_PROBES } from "../scripts/smoke.mjs";

const BASE = "https://defiscoring.com";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const ADDR = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const HOME = "<!doctype html><html><head><title>DeFi Scoring — on-chain credit score</title></head><body></body></html>";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

function makeEnv({ workerSha = SHA, siteSha = SHA } = {}) {
  return {
    HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(),
    ALLOWED_ORIGINS: BASE, RELEASE_SHA: workerSha,
    ASSETS: { fetch: async (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/release.json" && siteSha) {
        return new Response(JSON.stringify({ sha: siteSha }), { headers: { "content-type": "application/json" } });
      }
      // single-page-application not_found_handling: everything else is home.
      return new Response(HOME, { headers: { "content-type": "text/html; charset=utf-8" } });
    } },
  };
}
const through = (env, mutate) => async (url, init) => {
  const res = await worker.fetch(new Request(url, { method: init?.method || "GET" }), env, { waitUntil() {} });
  return mutate ? mutate(new URL(url).pathname, res) : res;
};
const fast = { timeoutMs: 2000, retries: 1, retryDelayMs: 1, settle: 2, settleDelayMs: 1 };
const failedNames = (o) => o.results.filter((r) => !r.ok).map((r) => r.name);
const badgeCheck = (o) => o.results.find((r) => r.name === "badge-svg");
const STATUS_HEADER = "x-defiscoring-data-status";
// What the badge route answers, read the way a monitor would read it.
async function badgeOf(env) {
  const res = await worker.fetch(new Request(`${BASE}/badge/${ADDR}.svg`), env, { waitUntil() {} });
  const body = await res.text();
  return { svg: (res.headers.get("content-type") || "").startsWith("image/svg+xml"), cache: res.headers.get("cache-control"),
    marker: res.headers.get(STATUS_HEADER), label: (body.match(/aria-label="([^"]*)"/) || [])[1], body };
}
// A badge answer with a given accessible label, in place of the router's.
const withLabel = (label, headers = {}) => (p, res) => p.startsWith("/badge/")
  ? new Response(`<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${label}"><title>${label}</title></svg>`,
      { headers: { "content-type": "image/svg+xml; charset=utf-8", ...headers } })
  : res;
// The score history read fails; every other statement reaches the database.
// `times` bounds the fault to the first reads; `reads` counts every attempt.
const faultyDb = (db, how, times = Infinity) => {
  const f = {
    reads: 0,
    prepare(sql) {
      if (!/FROM health_scores/i.test(sql)) return db.prepare(sql);
      if (++f.reads > times) return db.prepare(sql);
      if (how === "throws") throw new Error("synthetic D1 read failure");
      return { bind: () => ({ first: async () => { throw new Error("synthetic D1 rejection"); } }) };
    },
    batch: (stmts) => db.batch(stmts),
    exec: (sql) => db.exec(sql),
  };
  return f;
};

(async () => {
  // ---- the defect itself, pinned: HEAD on the badge is the HTML fallback
  const env = makeEnv();
  const head = await worker.fetch(new Request(`${BASE}/badge/${ADDR}.svg`, { method: "HEAD" }), env, { waitUntil() {} });
  const get  = await worker.fetch(new Request(`${BASE}/badge/${ADDR}.svg`), env, { waitUntil() {} });
  check("GET on the badge is an SVG", (get.headers.get("content-type") || "").startsWith("image/svg+xml"), get.headers.get("content-type"));
  check("HEAD on the badge is NOT (it is the HTML fallback) — why the old `curl -I` check could never pass",
    (head.headers.get("content-type") || "").startsWith("text/html"), head.headers.get("content-type"));

  // ---- a healthy release, unscored wallet
  let out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(env), ...fast });
  check("a healthy release passes every check", out.ok, out.results);
  check("the badge check reports the unscored state by name",
    /unscored/.test(out.results.find((r) => r.name === "badge-svg").detail), out.results);

  // ---- same release, wallet now has a persisted score
  await env.HEALTH_DB.prepare(
    "INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)"
  ).bind(ADDR, 712, JSON.stringify({ source: "wallet-score", coverage: 0.9 }), Date.now()).run();
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(env), ...fast });
  check("it also passes once the wallet is scored", out.ok, out.results);
  check("and the badge check reads the score back", /712/.test(out.results.find((r) => r.name === "badge-svg").detail), out.results);
  check("the seeded 712 reads back as 712 through the real router, with the five-minute cache",
    (await badgeOf(env)).label === "DeFi Score 712 Good · 90% data" && (await badgeOf(env)).cache === "public, max-age=300, s-maxage=300",
    await badgeOf(env));

  // ---- the score token is read whole (#591). The old check looked for a
  // three-digit run anywhere in the label, so the 712 inside "-712" and the
  // 850 inside "850.5" satisfied it.
  for (const [token, band] of [["-712", "Poor"], ["850.5", "Excellent"], ["712.9", "Good"], ["0.712", "Poor"],
    ["299", "Poor"], ["851", "Excellent"], ["7120", "Excellent"], ["0712", "Good"], ["+712", "Good"], ["712.0", "Good"], ["7.12e2", "Good"]]) {
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel(`DeFi Score ${token} ${band}`)), ...fast });
    const b = badgeCheck(out);
    check(`a badge labelled ${token} fails badge-svg, and only that, quoting the token`,
      failedNames(out).join() === "badge-svg" && b.detail.includes(`"${token}"`), { failed: failedNames(out), detail: b.detail });
  }
  for (const rest of ["300 Poor", "712 Good", "850 Excellent", "712 Good · 65% data", "— no scan yet"]) {
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel(`DeFi Score ${rest}`)), ...fast });
    check(`a badge labelled "${rest}" passes`, out.ok, failedNames(out));
  }
  // #820: scores are held while the site is not up to date.
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel("DeFi Score Paused last 2026-12-20", { [STATUS_HEADER]: "stale" })), ...fast });
  check("a held badge, marked stale and dated, passes", out.ok && /^held: /.test(badgeCheck(out).detail), badgeCheck(out).detail);
  for (const [label, headers] of [["DeFi Score Paused last 2026-12-20", {}], ["DeFi Score Paused", { [STATUS_HEADER]: "stale" }], ["DeFi Score Paused last 712", { [STATUS_HEADER]: "stale" }], ["DeFi Score Paused last date unknown", { [STATUS_HEADER]: "stale" }]]) {
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel(label, headers)), ...fast });
    check(`a paused badge without its marker or its date ("${label}"${headers[STATUS_HEADER] ? ", marked" : ""}) fails badge-svg, and only that`, failedNames(out).join() === "badge-svg" && /a paused badge needs/.test(badgeCheck(out).detail), badgeCheck(out).detail);
  }
  for (const label of ["DeFi Score — 712", "DeFi Score — no scan yet 712", "712 Good", "DeFi Score"]) {
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel(label)), ...fast });
    check(`a label that is neither a score nor the unscored state ("${label}") fails badge-svg, and only that`,
      failedNames(out).join() === "badge-svg", { failed: failedNames(out), detail: badgeCheck(out).detail });
  }

  // The same values as stored rows, through the real router. Both writers
  // clamp to an integer in 300-850, so these rows are synthetic; what the
  // badge shows for one is an open decision (#591), and the check must fail
  // whichever way it goes.
  for (const [stored, ok] of [[-712, false], [850.5, false], [712.9, false], [0.712, false], [299, false], [851, false], [7120, false],
    [300, true], [712, true], [850, true]]) {
    const e = makeEnv();
    await e.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
      .bind(ADDR, stored, "{}", Date.now()).run();
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(e), ...fast });
    check(`a stored ${stored} ${ok ? "passes every check" : "fails badge-svg, and only that"}`,
      ok ? out.ok : failedNames(out).join() === "badge-svg", { failed: failedNames(out), detail: badgeCheck(out).detail });
  }

  // ---- a read that could not be made is not an empty history (#591).
  // `env` holds the 712 from above; only the read is broken.
  const realDb = env.HEALTH_DB;
  for (const [name, db] of [
    ["the read throws", faultyDb(realDb, "throws")],
    ["the read rejects", faultyDb(realDb, "rejects")],
    ["the database is not bound", undefined],
  ]) {
    env.HEALTH_DB = db;
    const b = await badgeOf(env);
    check(`${name}: the badge does not say "no scan yet", and shows no number`,
      b.svg && !/no scan yet/i.test(b.body) && !/\d{3}/.test(b.label), b.label);
    check(`${name}: the answer may not be stored by any cache`, b.cache === "no-store", b.cache);
    check(`${name}: the answer carries the machine-readable status`, b.marker === "unavailable", b.marker);
    const readsBefore = db ? db.reads : 0;
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(env), ...fast });
    check(`${name}: the smoke run fails badge-svg, and only that, saying the score could not be read and how often it asked`,
      failedNames(out).join() === "badge-svg" && /could not be read/.test(badgeCheck(out).detail) &&
      badgeCheck(out).detail.endsWith(`after ${fast.settle} re-check(s)`), { failed: failedNames(out), detail: badgeCheck(out).detail });
    if (db) check(`${name}: a fault that persists is asked once plus the settle window, no more`, db.reads - readsBefore === 1 + fast.settle, db.reads - readsBefore);
  }

  // One failed read is not an unreachable database. The worker answers it
  // with HTTP 200 and the marker, which the 5xx retry never sees, so before
  // the re-check a single dropped query during verification ended a good
  // release as published-unverified.
  for (const how of ["throws", "rejects"]) {
    const once = faultyDb(realDb, how, 1);
    env.HEALTH_DB = once;
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(env), ...fast, retries: 0 });
    check(`the read ${how} once, then works: the smoke run passes, reading 712 on the re-check`,
      out.ok && once.reads === 2 && /712/.test(badgeCheck(out).detail) && /readable after 1 re-check\(s\)/.test(badgeCheck(out).detail),
      { failed: failedNames(out), reads: once.reads, detail: badgeCheck(out).detail });
  }
  {
    // …and the window is a bound: a read still failing at its end fails the check.
    const long = faultyDb(realDb, "throws", 1 + fast.settle);
    env.HEALTH_DB = long;
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(env), ...fast });
    check("the read fails for the whole settle window and would work on the next ask: badge-svg still fails",
      failedNames(out).join() === "badge-svg" && long.reads === 1 + fast.settle, { failed: failedNames(out), reads: long.reads });
  }
  env.HEALTH_DB = realDb;
  let after = await badgeOf(env);
  check("once the fault is gone the next read shows 712 with the normal cache header and no status marker",
    after.label === "DeFi Score 712 Good · 90% data" && after.cache === "public, max-age=300, s-maxage=300" && after.marker === null, after);
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(env), ...fast });
  check("…and the smoke run passes again", out.ok, failedNames(out));
  after = await badgeOf(makeEnv());
  check("a successful read with no row still says \"no scan yet\" with the 60-second cache and no status marker",
    after.label === "DeFi Score — no scan yet" && after.cache === "public, max-age=60, s-maxage=60" && after.marker === null, after);

  // The check reads the marker as well as the label: either one alone fails it.
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel("DeFi Score — no scan yet", { [STATUS_HEADER]: "unavailable" })), ...fast });
  check("an unavailable marker on a badge that still says \"no scan yet\" fails badge-svg, and only that",
    failedNames(out).join() === "badge-svg" && /could not be read/.test(badgeCheck(out).detail), { failed: failedNames(out), detail: badgeCheck(out).detail });
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel("DeFi Score 712 Good", { [STATUS_HEADER]: "unavailable" })), ...fast });
  check("an unavailable marker on a badge that shows a number fails badge-svg too",
    failedNames(out).join() === "badge-svg" && /could not be read/.test(badgeCheck(out).detail), { failed: failedNames(out), detail: badgeCheck(out).detail });
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel("DeFi Score — unavailable")), ...fast });
  // The message is matched, not the word: the label is quoted in every
  // error, so /unavailable/ would also match a failure of the token parse.
  check("an unavailable label without the marker fails badge-svg, and only that, as a score that could not be read",
    failedNames(out).join() === "badge-svg" && /could not be read/.test(badgeCheck(out).detail), { failed: failedNames(out), detail: badgeCheck(out).detail });
  // A label the token parse accepts: only the label clause can fail this one.
  for (const label of ["DeFi Score 712 Good · unavailable", "DeFi Score — no scan yet · Unavailable"]) {
    out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), withLabel(label)), ...fast });
    check(`a label that parses and also says unavailable ("${label}") fails badge-svg, as a score that could not be read`,
      failedNames(out).join() === "badge-svg" && /could not be read/.test(badgeCheck(out).detail), { failed: failedNames(out), detail: badgeCheck(out).detail });
  }

  // ---- each way a release can be wrong fails the check that names it
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv({ workerSha: "f".repeat(40) })), ...fast });
  check("an older worker still answering fails worker-release, and only that",
    JSON.stringify(failedNames(out)) === '["worker-release"]', failedNames(out));

  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv({ workerSha: "" })), ...fast });
  check("a worker deployed without a release id fails worker-release", failedNames(out).includes("worker-release"), failedNames(out));

  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv({ siteSha: "e".repeat(40) })), ...fast });
  check("an older static build fails site-release, and only that",
    JSON.stringify(failedNames(out)) === '["site-release"]', failedNames(out));

  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv({ siteSha: null })), ...fast });
  const sr = out.results.find((r) => r.name === "site-release");
  check("a build with no release.json fails site-release and names the HTML fallback",
    !sr.ok && /HTML fallback/.test(sr.detail), sr);

  // The badge route answering HTML — what the old check saw on every run.
  let htmlBadgeCalls = 0;
  const htmlBadge = (p, res) => p.startsWith("/badge/")
    ? (htmlBadgeCalls++, new Response(HOME, { headers: { "content-type": "text/html" } })) : res;
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), htmlBadge), ...fast });
  check("the HTML fallback answering for the badge fails badge-svg, and only that, at once: a wrong answer is not asked again",
    JSON.stringify(failedNames(out)) === '["badge-svg"]' && htmlBadgeCalls === 1, { failed: failedNames(out), htmlBadgeCalls });

  const ghPages = (p, res) => {
    if (p !== "/") return res;
    const h = new Headers(res.headers); h.set("x-github-request-id", "ABCD:1234");
    return new Response(res.body, { status: res.status, headers: h });
  };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), ghPages), ...fast });
  check("GitHub Pages answering for the apex fails home-page", failedNames(out).includes("home-page"), failedNames(out));

  const notJson = (p, res) => p === "/health" ? new Response("upstream error", { status: 200, headers: { "content-type": "application/json" } }) : res;
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), notJson), ...fast });
  const wh = out.results.find((r) => r.name === "worker-health");
  check("a /health body that is not JSON fails worker-health structurally", !wh.ok && /not JSON/.test(wh.detail), wh);

  // ---- the Worker's own version id (#585): the real /health, read by the
  // reader the attestation uses
  {
    const V = "11111111-2222-4333-8444-555555555555";
    const health = async (extra) => {
      const r = await worker.fetch(new Request(BASE + "/health"), { ...makeEnv(), ...extra }, { waitUntil() {}, passThroughOnException() {} });
      const body = await r.text();
      return { json: JSON.parse(body), read: readWorker({ status: r.status, type: "application/json", body }) };
    };
    const bound = await health({ CF_VERSION_METADATA: { id: V, tag: "", timestamp: "2026-12-23T00:00:00Z" } });
    check("/health reports the version_metadata id as `version`, and the attestation reads it",
      bound.json.version === V && bound.read.version_id === V && bound.read.sha === SHA, bound);
    const bare = await health({});
    check("/health without the binding reports version null, never an invented id",
      bare.json.version === null && bare.read.version_id === undefined && bare.read.version_invalid === undefined && bare.read.sha === SHA, bare);
  }

  // ---- propagation: the previous worker answers once, then the new one
  const propEnv = makeEnv({ workerSha: "f".repeat(40) });
  let healthCalls = 0;
  const propagating = async (url, init) => {
    if (new URL(url).pathname === "/health" && healthCalls++ >= 1) propEnv.RELEASE_SHA = SHA;
    return through(propEnv)(url, init);
  };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: propagating, ...fast });
  check("a release that propagates within the settle window passes", out.ok, out.results);

  // ---- propagation of the static build (#77): the previous version has no
  // release.json at all, so the first answer is the HTML fallback; then the
  // new build answers. The a7d354c deploy failed exactly here on its first read.
  const siteEnv = makeEnv({ siteSha: null });
  let siteCalls = 0;
  const sitePropagating = async (url, init) => {
    if (new URL(url).pathname === "/release.json" && siteCalls++ >= 1) siteEnv.ASSETS = makeEnv().ASSETS;
    return through(siteEnv)(url, init);
  };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: sitePropagating, ...fast });
  const srp = out.results.find((r) => r.name === "site-release");
  check("an old build without release.json, then the new build, passes site-release within the settle window",
    out.ok && /settled after 1 re-check/.test(srp.detail), out.results);
  check("…and it was re-polled rather than failed on the first HTML answer", siteCalls >= 2, siteCalls);

  // Persisting fallback still fails, naming the fallback and the re-checks.
  let fallbackCalls = 0;
  const alwaysFallback = async (url, init) => {
    if (new URL(url).pathname === "/release.json") fallbackCalls++;
    return through(makeEnv({ siteSha: null }))(url, init);
  };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: alwaysFallback, ...fast });
  const srf = out.results.find((r) => r.name === "site-release");
  check("an HTML fallback that persists past the settle window still fails site-release",
    !srf.ok && /HTML fallback/.test(srf.detail) && /after 2 re-check/.test(srf.detail) && fallbackCalls === 1 + fast.settle, { srf, fallbackCalls });

  // A different wrong answer (404 / other type) is not re-polled.
  let notFoundCalls = 0;
  const notFound = (p, res) => {
    if (p !== "/release.json") return res;
    notFoundCalls++;
    return new Response("nope", { status: 404, headers: { "content-type": "text/plain" } });
  };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), notFound), ...fast });
  check("a non-fallback wrong answer (404) fails site-release at once, without re-polling",
    failedNames(out).join() === "site-release" && notFoundCalls === 1, { failed: failedNames(out), notFoundCalls });

  // ---- worker-release settling counts only healthy answers (deploy audit)
  // Each re-poll must itself be HTTP 200 + application/json + ok:true; a
  // body that merely carries the right "release" does not count.
  const settlingHealth = (seq) => {
    let n = 0;
    return async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health" && new URL(url).hostname === "defiscoring.com") {
        const step = seq[Math.min(n++, seq.length - 1)];
        if (step === "old") return through(makeEnv({ workerSha: "f".repeat(40) }))(url, init);
        if (step === "new") return through(makeEnv())(url, init);
        return step();
      }
      return through(makeEnv())(url, init);
    };
  };
  const json = (o, status = 200, type = "application/json") => () => new Response(JSON.stringify(o), { status, headers: { "content-type": type } });
  const wrState = (o) => o.results.find((r) => r.name === "worker-release");

  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: settlingHealth(["old", json({ ok: false, error: "warming" }, 503), "new"]), ...fast, retries: 0 });
  check("worker settling: old → 503 → new healthy release passes, after re-checks", out.ok && /settled after 2/.test(wrState(out).detail), out.results);

  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: settlingHealth(["old", json({ ok: false, release: SHA }, 503)]), ...fast, retries: 0 });
  check("worker settling: a 503 carrying the new release never counts; fails worker-release naming the unhealthy answer",
    failedNames(out).join() === "worker-release" && /unhealthy on the last re-check \(no answer after 1 attempt\(s\): HTTP 503\)/.test(wrState(out).detail), wrState(out));
  check("worker settling: a 503 after a healthy old answer stays a wrong release (assertion), not unreachable",
    smokeRecord(out, { base: BASE, sha: SHA }).results.find((r) => r.name === "worker-release").kind === "assertion",
    smokeRecord(out, { base: BASE, sha: SHA }).results);

  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: settlingHealth(["old", json({ ok: true, release: SHA }, 200, "text/html")]), ...fast });
  check("worker settling: an HTML answer carrying the new release never counts (wrong MIME)",
    failedNames(out).join() === "worker-release" && /expected application\/json, got text\/html/.test(wrState(out).detail), wrState(out));

  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: settlingHealth(["old", json({ ok: false, release: SHA })]), ...fast });
  check("worker settling: 200 JSON with ok:false carrying the new release never counts",
    failedNames(out).join() === "worker-release" && /ok is false/.test(wrState(out).detail), wrState(out));

  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: settlingHealth(["old"]), ...fast });
  check("worker settling: a persistent mismatch fails after the settle window, naming the stale release",
    failedNames(out).join() === "worker-release" && /reports release "f{40}".*after 2 re-check/.test(wrState(out).detail), wrState(out));

  // ---- site-release: stale, wrong MIME, persistent mismatch
  const siteSeq = (seq) => {
    let n = 0;
    return async (url, init) => {
      if (new URL(url).pathname === "/release.json") {
        const step = seq[Math.min(n++, seq.length - 1)];
        if (typeof step === "function") return step();
        return through(makeEnv({ siteSha: step }))(url, init);
      }
      return through(makeEnv())(url, init);
    };
  };
  const srState = (o) => o.results.find((r) => r.name === "site-release");
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: siteSeq(["e".repeat(40), SHA]), ...fast });
  check("site settling: a stale marker that turns into the candidate within the window passes", out.ok && /settled after 1/.test(srState(out).detail), out.results);
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: siteSeq(["e".repeat(40)]), ...fast });
  check("site settling: a persistent mismatch fails, naming the stale marker and the re-checks",
    failedNames(out).join() === "site-release" && /reports "e{40}", expected .* after 2 re-check/.test(srState(out).detail), srState(out));
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: siteSeq([json({ sha: SHA }, 200, "text/plain")]), ...fast });
  check("site: a marker served with the wrong MIME fails site-release even when the sha matches",
    failedNames(out).join() === "site-release" && /expected application\/json, got text\/plain/.test(srState(out).detail), srState(out));

  // ---- both public markers must name the exact candidate
  out = await runSmoke({ base: BASE, sha: SHA.slice(0, 7), fetchImpl: through(makeEnv()), ...fast });
  check("an abbreviated sha is not the candidate: both markers must match the exact 40-char commit",
    JSON.stringify(failedNames(out)) === '["worker-release","site-release"]', failedNames(out));

  // ---- www → apex redirect is part of the production contract
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv()), ...fast });
  const wr = out.results.find((r) => r.name === "www-redirect");
  check("www-redirect: the real router answers 301 to the same path on the apex", wr?.ok && /301 → https:\/\/defiscoring\.com\/\?canary=www/.test(wr.detail), wr);
  check("www-redirect: it asks for the root and for a deep path with two query parameters, and names both targets",
    WWW_PROBES.length === 2 && WWW_PROBES.some((p) => /^\/[^?]+\/\?[^&]+&[^&]+$/.test(p)) && WWW_PROBES.every((p) => wr.detail.includes(BASE + p)), wr);
  const wwwServes = async (url, init) => new URL(url).hostname.startsWith("www.")
    ? new Response(HOME, { headers: { "content-type": "text/html" } }) : through(makeEnv())(url, init);
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: wwwServes, ...fast });
  check("www-redirect: www serving a second copy of the site (200) fails www-redirect, and only that",
    failedNames(out).join() === "www-redirect" && /expected HTTP 301, got 200/.test(out.results.find((r) => r.name === "www-redirect").detail), out.results);
  const wwwElsewhere = async (url, init) => new URL(url).hostname.startsWith("www.")
    ? new Response(null, { status: 301, headers: { location: "https://example.com/" } }) : through(makeEnv())(url, init);
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: wwwElsewhere, ...fast });
  check("www-redirect: a redirect to anywhere but the same apex path fails", failedNames(out).join() === "www-redirect", failedNames(out));
  const wwwDetail = (o) => o.results.find((r) => r.name === "www-redirect").detail;
  // Path lost, query kept: the root probe cannot see this, the deep one does.
  const wwwToHome = async (url, init) => new URL(url).hostname.startsWith("www.")
    ? new Response(null, { status: 301, headers: { location: BASE + "/" + new URL(url).search } }) : through(makeEnv())(url, init);
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: wwwToHome, ...fast });
  check("www-redirect: a redirect that keeps the query but sends every path to the home page fails on the deep path",
    failedNames(out).join() === "www-redirect" && /^\/pricing\/\?canary=www&x=1: Location is "https:\/\/defiscoring\.com\/\?canary=www&x=1"/.test(wwwDetail(out)), out.results);
  const wwwDropsQuery = async (url, init) => new URL(url).hostname.startsWith("www.")
    ? new Response(null, { status: 301, headers: { location: BASE + new URL(url).pathname } }) : through(makeEnv())(url, init);
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: wwwDropsQuery, ...fast });
  check("www-redirect: a redirect that drops the query fails", failedNames(out).join() === "www-redirect" && /Location is "https:\/\/defiscoring\.com\/", expected/.test(wwwDetail(out)), out.results);
  // The right Location, but the apex answers it with another redirect.
  const secondHop = async (url, init) => {
    const u = new URL(url);
    if (u.hostname.startsWith("www.")) return new Response(null, { status: 301, headers: { location: BASE + u.pathname + u.search } });
    if (u.pathname === "/pricing/") return new Response(null, { status: 302, headers: { location: BASE + "/pricing" + u.search } });
    return through(makeEnv())(url, init);
  };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: secondHop, ...fast });
  check("www-redirect: a Location that itself redirects (a second hop) fails",
    failedNames(out).join() === "www-redirect" && /answers a second redirect \(HTTP 302 /.test(wwwDetail(out)), out.results);
  // The right Location, but the apex does not serve it: a 404 or a JSON body
  // where the page should be is a broken deep route, not a working redirect.
  const brokenTarget = (status, type) => async (url, init) => {
    const u = new URL(url);
    if (u.hostname.startsWith("www.")) return new Response(null, { status: 301, headers: { location: BASE + u.pathname + u.search } });
    if (u.pathname === "/pricing/") return new Response(type === "text/html" ? "<!doctype html><title>Not found</title>" : "{}", { status, headers: { "content-type": type } });
    return through(makeEnv())(url, init);
  };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: brokenTarget(404, "text/html"), ...fast });
  check("www-redirect: a Location the apex answers with 404 fails, naming the probe and the status",
    failedNames(out).join() === "www-redirect" && /^\/pricing\/\?canary=www&x=1: https:\/\/defiscoring\.com\/pricing\/\?canary=www&x=1 answers expected HTTP 200, got 404/.test(wwwDetail(out)), out.results);
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: brokenTarget(200, "application/json"), ...fast });
  check("www-redirect: a Location the apex answers with a non-HTML body fails",
    failedNames(out).join() === "www-redirect" && /answers expected text\/html, got application\/json/.test(wwwDetail(out)), out.results);

  // ---- after the cutover: apex and www both land on the Pages router, with
  // the API Worker behind its service binding. The canary must still pass,
  // so the router has to answer www itself; the Worker's route is gone.
  const pagesAssets = { fetch: async (req) => {
    const p = new URL(req.url).pathname;
    if (p === "/release.json") return new Response(JSON.stringify({ sha: SHA }), { headers: { "content-type": "application/json" } });
    return ["/", "/pricing/"].includes(p) ? new Response(HOME, { headers: { "content-type": "text/html; charset=utf-8" } })
      : new Response("<!doctype html><title>Not found</title>", { status: 404, headers: { "content-type": "text/html; charset=utf-8" } });
  } };
  const apiEnv = makeEnv();
  let wwwSeenByWorker = 0;
  const api = { fetch: (req) => { if (new URL(req.url).hostname.startsWith("www.")) wwwSeenByWorker++; return worker.fetch(req, apiEnv, { waitUntil() {} }); } };
  const throughPages = (url, init) => router.fetch(new Request(url, { method: init?.method || "GET" }), { ASSETS: pagesAssets, API: api });
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: throughPages, ...fast });
  check("Pages router + API Worker on apex and www: a healthy release passes every check, www-redirect included", out.ok, out.results);
  check("…and the redirect is the router's own answer: no www request reaches the Worker", wwwSeenByWorker === 0, wwwSeenByWorker);

  out = await runSmoke({ base: "https://staging.example.workers.dev", sha: SHA, fetchImpl: through(makeEnv()), ...fast, www: false });
  check("www-redirect: not checked for a non-apex base or with www:false", /not checked/.test(out.results.find((r) => r.name === "www-redirect").detail));

  // ---- transient vs wrong
  let calls = 0;
  const flaky = (inner) => async (url, init) => {
    if (new URL(url).pathname === "/health" && calls++ === 0) return new Response("bad gateway", { status: 502 });
    return inner(url, init);
  };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: flaky(through(makeEnv())), ...fast });
  check("one transient 502 is retried and the run still passes", out.ok && calls === 2, { ok: out.ok, calls });

  const dead = async () => { throw new Error("connect ETIMEDOUT"); };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: dead, ...fast });
  check("a host that never answers fails every check rather than hanging",
    !out.ok && out.results.every((r) => !r.ok), out.results.map((r) => r.ok));
  check("and says how many attempts it made", /2 attempt/.test(out.results[0].detail), out.results[0].detail);

  // A platform that answers 5xx on every attempt has given no answer: the
  // same as a host that is down, never a wrong release (#77, #584).
  let served5xx = 0;
  const all503 = async () => { served5xx++; return new Response("<html>service unavailable</html>", { status: 503, headers: { "content-type": "text/html" } }); };
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: all503, ...fast });
  let rec = smokeRecord(out, { base: BASE, sha: SHA });
  check("a persistent 503 on every path fails every check", !out.ok && out.results.every((r) => !r.ok), out.results.map((r) => r.ok));
  check("…each saying it got no answer after its attempts, naming the status",
    out.results.filter((r) => r.name !== "worker-release").every((r) => /^no answer after 2 attempt\(s\): HTTP 503$/.test(r.detail)), out.results);
  check("…and it was retried, not judged on the first 503", served5xx >= 2 * (out.results.length - 1), served5xx);
  check("a persistent 503 on every path is unreachable, not an assertion",
    rec.unreachable === true && rec.results.every((r) => r.kind === "unreachable" || r.kind === "skipped") &&
    !rec.results.some((r) => r.kind === "assertion"), rec);

  // A 5xx only on the badge: that check got no answer; the rest pass.
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), (p, res) => p.startsWith("/badge/") ? new Response("bad gateway", { status: 502 }) : res), ...fast });
  rec = smokeRecord(out, { base: BASE, sha: SHA });
  check("a 502 on every attempt for the badge alone fails badge-svg as unreachable, and only that",
    failedNames(out).join() === "badge-svg" && rec.results.find((r) => r.name === "badge-svg").kind === "unreachable" && rec.unreachable === true, rec.results);

  // A 4xx is an answer, and a wrong one: not retried, an assertion.
  let calls404 = 0;
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), (p, res) => { if (p === "/health") { calls404++; return new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); } return res; }), ...fast });
  rec = smokeRecord(out, { base: BASE, sha: SHA });
  check("a 404 on /health is a wrong answer: asked once, an assertion",
    calls404 === 1 && rec.results.find((r) => r.name === "worker-health").kind === "assertion" && rec.unreachable === false, { calls404, r: rec.results[0] });

  // ---- the CLI: no run without the commit it must prove
  const SCRIPT = fileURLToPath(new URL("../scripts/smoke.mjs", import.meta.url));
  // The children get the net guard and an unroutable base: if the --sha gate
  // were ever lost they would fail fast here, never reach a real host.
  const NET_GUARD = fileURLToPath(new URL("./lib/net-guard.mjs", import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, ["--import", NET_GUARD, SCRIPT, ...args.map((a) => (a === BASE ? "http://127.0.0.1:9" : a))],
    { encoding: "utf8", timeout: 20000, env: { ...process.env, GITHUB_STEP_SUMMARY: "", DEFI_NET_GUARD: "enforce" } });
  for (const [label, args] of [
    ["without --sha", ["--base", BASE]],
    ["with an empty --sha", ["--base", BASE, "--sha", ""]],
    ["with an abbreviated --sha", ["--base", BASE, "--sha", SHA.slice(0, 7)]],
    ["with a 40-char --sha that is not hex", ["--base", BASE, "--sha", "g".repeat(40)]],
    ["with an uppercase --sha", ["--base", BASE, "--sha", SHA.toUpperCase()]],
    ["without --base", ["--sha", SHA]],
  ]) {
    const r = cli(...args);
    check(`CLI ${label} exits 2 with the usage line, before any request`, r.status === 2 && /usage: smoke\.mjs --base <url> --sha <40-hex commit>/.test(r.stderr) && !/PASS|FAIL/.test(r.stdout),
      { status: r.status, stderr: r.stderr, stdout: r.stdout });
  }

  // ---- the summary a human reads
  const bad = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv({ workerSha: "f".repeat(40) })), ...fast });
  const md = summarize(bad, { base: BASE, sha: SHA });
  check("a failed run is summarised as published-but-unverified, naming the check",
    /Published, but verification FAILED/.test(md) && /`worker-release`/.test(md) && /is live/.test(md), md);
  check("a clean run is summarised as verified",
    /Published and verified/.test(summarize({ ok: true, results: [] }, { base: BASE, sha: SHA })));
  check("every check has a distinct name", new Set(CHECKS.map((c) => c.name)).size === CHECKS.length);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
