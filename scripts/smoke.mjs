#!/usr/bin/env node
// Post-deploy production verification.
//
//   node scripts/smoke.mjs --base https://defiscoring.com --sha <40-hex commit>
//
// Replaces a four-line shell block that printed itself and `exit 1` without
// saying which line failed — and whose badge line could never pass: it used
// `curl -I` (HEAD), the worker only routes GET /badge/*, and a HEAD falls
// through to the static HTML fallback, so the SVG check read `text/html` on
// every deploy since it was written.
//
// Each check is named, bounded, and reports what it expected and what it got.
// Transient failures (network errors, timeouts, 5xx) are retried; a wrong
// answer is not, because retrying cannot make a wrong answer right. An answer
// that describes a moment (an older release still propagating, a score read
// that failed) is asked again within the settle window.
//
// The checks assert identity, not just liveness: an older release, or the
// HTML fallback answering for a route that should be dynamic, must fail.
// Exported so test/smoke.mjs can run the same code against the real router.
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const BADGE_ADDR = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
// What www-redirect asks the www host for.
export const WWW_PROBES = ["/?canary=www", "/pricing/?canary=www&x=1"];
// Set by the worker when a stored score could not be read (worker/handlers/badge.js).
const STATUS_HEADER = "x-defiscoring-data-status";

async function request(fetchImpl, url, { timeoutMs, retries, retryDelayMs, method = "GET" }) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, { method, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      // 5xx is the platform struggling, not the release being wrong: retry.
      // A 5xx on every attempt is no answer from the release at all, so it
      // ends as `no answer after N attempt(s): HTTP 5xx` (kind `unreachable`
      // in smokeRecord), the same as a network error, never as a wrong answer.
      if (res.status >= 500) { lastErr = new Error(`HTTP ${res.status}`); res.body?.cancel?.().catch(() => {}); }
      else return { res, body: await res.text(), attempts: attempt + 1 };
    } catch (e) {
      lastErr = e;
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
  }
  throw new Error(`no answer after ${retries + 1} attempt(s): ${lastErr && lastErr.message}`);
}

const mime = (res) => (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
const short = (s) => String(s).replace(/\s+/g, " ").slice(0, 120);

function expectStatusAndMime(r, status, type) {
  if (r.res.status !== status) throw new Error(`expected HTTP ${status}, got ${r.res.status}`);
  if (mime(r.res) !== type) {
    throw new Error(`expected ${type}, got ${mime(r.res) || "no content-type"} — ` +
      (mime(r.res) === "text/html" ? "the static HTML fallback answered for a route that should be dynamic" : short(r.body)));
  }
}

// A healthy /health answer, or an error saying which part is wrong.
function readHealth(r) {
  expectStatusAndMime(r, 200, "application/json");
  let j; try { j = JSON.parse(r.body); } catch { throw new Error(`body is not JSON: ${short(r.body)}`); }
  if (j.ok !== true) throw new Error(`ok is ${JSON.stringify(j.ok)}, not true`);
  return j;
}

export const CHECKS = [
  {
    name: "worker-health",
    what: "GET /health answers JSON with ok:true",
    async run(ctx) {
      ctx.health = readHealth(await ctx.get("/health"));
      return "ok:true";
    },
  },
  {
    name: "worker-release",
    what: "the API worker answering is the release that was just deployed",
    async run(ctx) {
      if (!ctx.health) throw new Error("skipped: worker-health did not pass");
      if (!ctx.sha) return "no --sha given; not checked";
      // Just after an upload an edge can still hand out the previous version.
      // That is propagation, so it is re-polled within a bound; a release
      // that is still wrong after the window is a real failure. A re-poll
      // counts only if it is itself healthy — HTTP 200, application/json,
      // ok:true — the same bar worker-health set: a 503 or an HTML page that
      // happens to carry a "release" field never satisfies the check.
      let seen = ctx.health.release ?? null, problem = null, i = 0;
      for (; seen !== ctx.sha && i < ctx.settle; i++) {
        await ctx.wait();
        try { seen = readHealth(await ctx.get("/health")).release ?? null; problem = null; }
        catch (e) { problem = e.message; }
      }
      if (problem) {
        throw new Error(`/health unhealthy on the last re-check (${problem}); last healthy answer reported release ` +
          `${JSON.stringify(seen)}, expected ${ctx.sha}, after ${i} re-check(s)`);
      }
      if (seen !== ctx.sha) {
        throw new Error(`/health reports release ${JSON.stringify(seen)}, expected ${ctx.sha} — ` +
          `an older worker is still answering after ${ctx.settle} re-check(s)`);
      }
      return ctx.sha.slice(0, 7) + (i ? ` (settled after ${i} re-check(s))` : "");
    },
  },
  {
    name: "site-release",
    what: "the static site being served is the build that was just deployed",
    async run(ctx) {
      // Either the parsed stamp, or the HTML fallback (a version published
      // without release.json — e.g. by the Git-integration publisher — still
      // answering during propagation). Anything else is a wrong answer now.
      const read = async () => {
        const r = await ctx.get("/release.json");
        if (r.res.status === 200 && mime(r.res) === "text/html") return { fallback: r };
        expectStatusAndMime(r, 200, "application/json");
        try { return { j: JSON.parse(r.body) }; } catch { throw new Error(`body is not JSON: ${short(r.body)}`); }
      };
      let got = await read();
      if (!ctx.sha) {
        if (got.fallback) expectStatusAndMime(got.fallback, 200, "application/json");
        return "no --sha given; not checked";
      }
      // Same rule as worker-release: an older answer — a different stamp OR
      // no stamp at all — is re-polled within the settle window (#77); one
      // that is still wrong after it is a real failure.
      const settled = () => !got.fallback && got.j.sha === ctx.sha;
      let i = 0;
      for (; !settled() && i < ctx.settle; i++) { await ctx.wait(); got = await read(); }
      if (got.fallback) {
        try { expectStatusAndMime(got.fallback, 200, "application/json"); } catch (e) {
          throw new Error(`${e.message} (still after ${i} re-check(s))`);
        }
      }
      if (got.j.sha !== ctx.sha) {
        throw new Error(`/release.json reports ${JSON.stringify(got.j.sha ?? null)}, expected ${ctx.sha} after ${ctx.settle} re-check(s)`);
      }
      return ctx.sha.slice(0, 7) + (i ? ` (settled after ${i} re-check(s))` : "");
    },
  },
  {
    name: "home-page",
    what: "GET / is our HTML home page, with HSTS, served by the worker",
    async run(ctx) {
      const r = await ctx.get("/");
      expectStatusAndMime(r, 200, "text/html");
      if (!/<title>[^<]*DeFi Scoring/i.test(r.body)) throw new Error("page <title> does not name DeFi Scoring");
      if (!r.res.headers.get("strict-transport-security")) throw new Error("no Strict-Transport-Security header");
      // Corroboration only — identity is established by site-release above,
      // not by the absence of one header.
      if (r.res.headers.get("x-github-request-id")) {
        throw new Error("x-github-request-id present: GitHub Pages is answering, not the worker (docs/DEPLOYMENT.md)");
      }
      return "html + HSTS";
    },
  },
  {
    name: "badge-svg",
    what: `GET /badge/<addr>.svg is an SVG stating a score or an explicit unscored state`,
    async run(ctx) {
      // A wrong shape (status, type, root element, no label) fails at once.
      const read = async () => {
        const r = await ctx.get(`/badge/${BADGE_ADDR}.svg`);
        expectStatusAndMime(r, 200, "image/svg+xml");
        // An optional XML declaration, then the root element must be <svg>.
        if (!/^\s*(<\?xml[^>]*\?>\s*)?<svg[\s>]/.test(r.body)) throw new Error(`root element is not <svg>: ${short(r.body)}`);
        const label = (r.body.match(/aria-label="([^"]*)"/) || [])[1];
        if (!label) throw new Error("svg has no aria-label, so it states nothing accessibly");
        const status = (r.res.headers.get(STATUS_HEADER) || "").trim().toLowerCase();
        return { label, status, unavailable: status === "unavailable" || /unavailable/i.test(label) };
      };
      // A score that could not be read is not an unscored wallet (#591). The
      // worker marks it in a header and in the label; either one fails here,
      // so a release that cannot reach its score history is not reported green.
      // The worker says so with HTTP 200, which request() does not retry, and
      // one failed read is not an unreachable database: it is asked again
      // within the settle window and fails only if it is still unavailable.
      let got = await read(), i = 0;
      for (; got.unavailable && i < ctx.settle; i++) { await ctx.wait(); got = await read(); }
      const { label, status } = got;
      if (got.unavailable) {
        throw new Error(`the score could not be read: the badge is marked unavailable ("${label}"` +
          (status ? `, ${STATUS_HEADER}: ${status}` : "") + `) after ${i} re-check(s)`);
      }
      const settledNote = i ? ` (readable after ${i} re-check(s))` : "";
      // The label is "DeFi Score <token> <rest>" and the token is read whole.
      // Looking for a three-digit run anywhere in the label accepted the 712
      // inside "-712" and the 850 inside "850.5".
      const m = label.match(/^DeFi Score (\S+)(?: (.*))?$/);
      if (!m) throw new Error(`aria-label is not "DeFi Score <score> <state>": "${label}"`);
      const [, token, rest = ""] = m;
      if (token === "—") {
        if (rest === "no scan yet") return `unscored: "${label}"` + settledNote;
        throw new Error(`aria-label states neither a 300–850 score nor "no scan yet": "${label}"`);
      }
      // Held (#820): current scores are paused, so the badge gives only the date
      // of the last one. The header and the date must both be there.
      if (token === "Paused") {
        if (status === "stale" && /^last \d{4}-\d{2}-\d{2}$/.test(rest)) return `held: "${label}"` + settledNote;
        throw new Error(`a paused badge needs ${STATUS_HEADER}: stale and the date of the last score: "${label}"` + (status ? `, ${STATUS_HEADER}: ${status}` : ""));
      }
      if (!/^[1-9]\d{2}$/.test(token) || Number(token) < 300 || Number(token) > 850) {
        throw new Error(`score token "${token}" is not an integer from 300 through 850: "${label}"`);
      }
      return `scored: "${label}"` + settledNote;
    },
  },
  {
    name: "www-redirect",
    what: "www. answers one 301 to the same path and query on the apex (the root and a deep path), and the apex serves that page, not a second copy of the site",
    async run(ctx) {
      if (!ctx.wwwBase) return "no www host for this base; not checked";
      // The root alone cannot tell a redirect to the home page, or one that
      // drops the query, from the right one; the deep path can. Each Location
      // is then fetched once: it must be an answer, not another redirect.
      const wants = [];
      for (const probe of WWW_PROBES) {
        const r = await ctx.getAbs(ctx.wwwBase + probe);
        const want = ctx.base + probe;
        if (r.res.status !== 301) throw new Error(`${probe}: expected HTTP 301, got ${r.res.status}`);
        const loc = r.res.headers.get("location");
        if (loc !== want) throw new Error(`${probe}: Location is ${JSON.stringify(loc)}, expected ${want}`);
        const next = await ctx.getAbs(want);
        if (next.res.status >= 300 && next.res.status < 400) {
          throw new Error(`${probe}: ${want} answers a second redirect (HTTP ${next.res.status} to ${JSON.stringify(next.res.headers.get("location"))})`);
        }
        // The destination must be the page itself: a 404 or a JSON body there
        // is a broken deep route that no other check reads.
        try { expectStatusAndMime(next, 200, "text/html"); }
        catch (e) { throw new Error(`${probe}: ${want} answers ${e.message}`); }
        wants.push(want);
      }
      return `301 → ${wants.join(" and ")}, each answered 200 text/html without a second redirect`;
    },
  },
];

export async function runSmoke({ base, sha = "", fetchImpl = fetch, timeoutMs = 10000, retries = 3, retryDelayMs = 3000,
                                 settle = 6, settleDelayMs = 5000, www = undefined }) {
  const root = base.replace(/\/+$/, "");
  // The www host is part of the production contract only for an apex base
  // (https://defiscoring.com → https://www.defiscoring.com). `www: false`
  // turns the check off; a string names another host.
  const u = new URL(root);
  const wwwBase = www === false ? null : typeof www === "string" ? www.replace(/\/+$/, "")
    : u.hostname.split(".").length === 2 ? `${u.protocol}//www.${u.host}` : null;
  const ctx = {
    sha, settle, base: root, wwwBase,
    getAbs: (url) => request(fetchImpl, url, { timeoutMs, retries, retryDelayMs }),
    wait: () => new Promise((r) => setTimeout(r, settleDelayMs)),
    get: (path) => request(fetchImpl, base.replace(/\/+$/, "") + path, { timeoutMs, retries, retryDelayMs }),
  };
  const results = [];
  for (const c of CHECKS) {
    try {
      results.push({ name: c.name, what: c.what, ok: true, detail: await c.run(ctx) });
    } catch (e) {
      results.push({ name: c.name, what: c.what, ok: false, detail: e.message });
    }
  }
  return { ok: results.every((r) => r.ok), results };
}

// The summary never echoes response bodies beyond a 120-char excerpt of an
// unexpected one, and no request carries credentials, so it is safe to print.
export function summarize({ ok, results }, { base, sha }) {
  const failed = results.filter((r) => !r.ok);
  const lines = [
    ok ? "## ✅ Published and verified" : "## ❌ Published, but verification FAILED",
    "",
    ok ? "" : `The upload succeeded — this release **is live**. ${failed.length} check(s) failed: ` +
      failed.map((f) => `\`${f.name}\``).join(", ") + ". Decide whether to roll back; re-running the upload will not help.",
    "",
    `Target \`${base}\`` + (sha ? ` · expected release \`${sha}\`` : ""),
    "",
    "| Check | Asserts | Result |",
    "|---|---|---|",
    ...results.map((r) => `| \`${r.name}\` | ${r.what} | ${r.ok ? "✅" : "❌"} ${String(r.detail).replace(/[\\|\r\n]/g, (character) => ({ "\\": "\\\\", "|": "\\|", "\r": " ", "\n": " " })[character])} |`),
  ];
  return lines.join("\n");
}

// Machine-readable result for the release record (#132). `kind` separates
// "no answer" (network, never reported as a wrong release) from a wrong answer.
export function smokeRecord({ ok, results }, { base, sha, at = new Date().toISOString() }) {
  const checks = results.map((r) => ({
    name: r.name, ok: r.ok, detail: String(r.detail),
    kind: r.ok ? "pass" : /^no answer after /.test(String(r.detail)) ? "unreachable"
      : /^skipped: /.test(String(r.detail)) ? "skipped" : "assertion",
  }));
  const failing = checks.filter((c) => !c.ok);
  return {
    schema: 1, base, sha: sha || null, checked_at: at, ok,
    // Host down: nothing answered. Checks skipped because a prerequisite got
    // no answer do not make it a wrong release.
    unreachable: !ok && failing.some((c) => c.kind === "unreachable") && failing.every((c) => c.kind !== "assertion"),
    results: checks,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : ""; };
  const base = arg("--base"), sha = arg("--sha");
  // The identity checks are the point of the canary (#77): without the
  // expected commit they would pass any release, so the CLI does not run
  // without one. Only the full 40-hex commit is accepted.
  if (!base || !/^[0-9a-f]{40}$/.test(sha)) {
    console.error("usage: smoke.mjs --base <url> --sha <40-hex commit> [--json <file>] [--no-www]" +
      (base ? `\n--sha must be the full 40-character lowercase commit, got ${JSON.stringify(sha)}` : ""));
    process.exit(2);
  }
  const out = await runSmoke({ base, sha, www: process.argv.includes("--no-www") ? false : undefined });
  for (const r of out.results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}: ${r.detail}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summarize(out, { base, sha }) + "\n");
  if (arg("--json")) fs.writeFileSync(arg("--json"), JSON.stringify(smokeRecord(out, { base, sha }), null, 2) + "\n");
  if (!out.ok) {
    console.error(`\n${out.results.filter((r) => !r.ok).length} check(s) failed: ` +
      out.results.filter((r) => !r.ok).map((r) => r.name).join(", "));
    process.exit(1);
  }
}
