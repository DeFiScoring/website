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
import { runSmoke, summarize, CHECKS } from "../scripts/smoke.mjs";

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
