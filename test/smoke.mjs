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
import { runSmoke, summarize, CHECKS, WWW_PROBES } from "../scripts/smoke.mjs";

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
  const htmlBadge = (p, res) => p.startsWith("/badge/")
    ? new Response(HOME, { headers: { "content-type": "text/html" } }) : res;
  out = await runSmoke({ base: BASE, sha: SHA, fetchImpl: through(makeEnv(), htmlBadge), ...fast });
  check("the HTML fallback answering for the badge fails badge-svg, and only that",
    JSON.stringify(failedNames(out)) === '["badge-svg"]', failedNames(out));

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
    failedNames(out).join() === "worker-release" && /unhealthy on the last re-check \(expected HTTP 200, got 503\)/.test(wrState(out).detail), wrState(out));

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
