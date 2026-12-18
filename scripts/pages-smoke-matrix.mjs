#!/usr/bin/env node
// Run the read-only public smoke matrix (docs/pages-smoke-matrix.json) for
// one stage against one host. GET and HEAD only: safe against production.
//
//   node scripts/pages-smoke-matrix.mjs --stage worker_today|pages_unbound|pages_bound \
//        --base <origin> (--project <pages project> | --apex | --local)
//
// --project  a <project>.pages.dev host (alias, 8-hex deployment or pr-<n>)
// --apex     the matrix's apex or www host, over https (owner-run: before the
//            cutover with worker_today, after it with pages_bound)
// --local    http://127.0.0.1 / localhost (tests, wrangler pages dev)
//
// On the www host no stage applies: every row is judged by the matrix's `www`
// rule, a 301 to the same path and query on the apex (see wwwExpectation).
//
// Exit: 0 every row as expected, 1 a row differs, 2 usage or refused target.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { targetProblem } from "./verify-pages-target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MATRIX = JSON.parse(fs.readFileSync(path.join(ROOT, "docs/pages-smoke-matrix.json"), "utf8"));
export const STAGES = ["worker_today", "pages_unbound", "pages_bound"];

// One `json` key: a literal is required exactly; {type} names the typeof;
// {match} is a regular expression a string value must match.
function jsonValueProblem(key, want, got) {
  if (want !== null && typeof want === "object") {
    if ("type" in want) return typeof got === want.type ? null : `${key} is ${JSON.stringify(got) ?? "absent"}, expected a ${want.type}`;
    if ("match" in want) return typeof got === "string" && new RegExp(want.match).test(got) ? null : `${key} is ${JSON.stringify(got) ?? "absent"}, expected a string matching ${want.match}`;
    return `the matrix states an unknown json form for ${key}`;
  }
  return got === want ? null : `${key} is ${JSON.stringify(got) ?? "absent"}, expected ${JSON.stringify(want)}`;
}

// A row passes only on the answer it states. There is no "anything but
// api_not_bound" form: an error page, a redirect or a page served in place of
// the API all differ from a stated status and content type. Where the stated
// answer is itself a page, `contains` names text only that page holds; where
// it is JSON, `json` names the keys (and their values or types) only the
// Worker's answer holds, so `{}` or `{"ok":false}` with the right type fails.
export function judge(expect, status, type, body, location, headers = new Headers()) {
  const json = (() => { try { return JSON.parse(body); } catch { return null; } })();
  if ("not_status" in expect) return status === expect.not_status ? `got ${status}` : null;
  if (!Number.isInteger(expect.status)) return "the matrix states no status for this stage";
  const got = `${status}${type ? " " + type : ""}`;
  const want = `${expect.status}${expect.type ? " " + expect.type : ""}${expect.location ? " → " + expect.location : ""}`;
  if (status !== expect.status) return `expected ${want}, got ${got}`;
  if (expect.type && type !== expect.type) return `expected ${expect.type}, got ${type || "no content-type"}`;
  if (expect.error && json?.error !== expect.error) return `expected error ${expect.error}, got ${body.slice(0, 80)}`;
  if (expect.contains && !body.includes(expect.contains)) return `expected a body containing ${expect.contains}, got ${body.slice(0, 80)}`;
  if (expect.json) {
    if (json === null || typeof json !== "object" || Array.isArray(json)) return `expected a JSON object body, got ${body.slice(0, 80)}`;
    for (const [k, want] of Object.entries(expect.json)) {
      const p = jsonValueProblem(k, want, json[k]);
      if (p) return `${p}: ${body.slice(0, 80)}`;
    }
  }
  for (const [name, token] of Object.entries(expect.headers || {})) {
    const value = headers.get(name) || "";
    if (!value.split(",").some((part) => part.trim().toLowerCase() === token.toLowerCase()))
      return `expected ${name}: ${token}, got ${value || "no header"}`;
  }
  if (expect.location && location !== expect.location) return `expected Location ${expect.location}, got ${location || "no Location"}`;
  return null;
}

// The www host is not a stage. Whoever answers it (the Worker's route today,
// the Pages router once www is a Pages custom domain) owes the same thing for
// every row: one 301 whose Location is the same path and query on the apex. A
// page answering there is a second copy of the site, so a 200 fails the row.
// Each request carries the rule's query, so a redirect that drops it fails.
// Returns null for any other host.
export function wwwExpectation(base, row) {
  if (new URL(base).hostname !== MATRIX.hosts.www) return null;
  const target = new URL(`${row.path}?${MATRIX.www.query}`, base);
  const request = target.pathname + target.search;
  target.hostname = MATRIX.hosts.apex;
  return { path: request, expect: { status: MATRIX.www.status, location: target.toString() } };
}

export function apexProblem(base) {
  let u; try { u = new URL(base); } catch { return "not a URL"; }
  const hosts = Object.values(MATRIX.hosts);
  return u.protocol === "https:" && !u.port && u.pathname === "/" && !u.search && !u.username && hosts.includes(u.hostname)
    ? null : `--apex accepts only https://${hosts.join(" or https://")}`;
}

// `fetchImpl` lets the tests answer for a host that cannot be reached offline.
export async function runMatrix(base, stage, { tries = 3, fetchImpl = fetch } = {}) {
  const rows = [];
  for (const row of MATRIX.rows) {
    const www = wwwExpectation(base, row);
    const expect = www ? www.expect : row[stage], reqPath = www ? www.path : row.path;
    let problem = null, status = null;
    for (let i = 0; i < tries; i++) {
      try {
        const res = await fetchImpl(base + reqPath, { method: row.method, redirect: "manual", signal: AbortSignal.timeout(10000) });
        const body = row.method === "HEAD" ? "" : await res.text();
        status = res.status;
        problem = judge(expect, res.status, (res.headers.get("content-type") || "").split(";")[0], body, res.headers.get("location"), res.headers);
        if (!problem && !www && stage === "pages_unbound" && row.owner === "worker" && row.method === "HEAD") {
          const pair = await fetchImpl(base + reqPath, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(10000) });
          const pairBody = await pair.text();
          problem = judge({ ...expect, error: "api_not_bound" }, pair.status,
            (pair.headers.get("content-type") || "").split(";")[0], pairBody, pair.headers.get("location"), pair.headers);
          if (problem) problem = "paired GET: " + problem;
        }
        const transient = problem && res.status >= 500;
        if (!transient) break;
      } catch (e) { problem = e.message; }
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
    rows.push({ id: row.id, req: `${row.method} ${reqPath}`, owner: row.owner, status, ok: !problem, problem });
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] ?? "" : ""; };
  const base = arg("--base").replace(/\/+$/, ""), stage = arg("--stage");
  const modes = ["--project", "--apex", "--local"].filter((m) => argv.includes(m));
  const usage = (m) => { console.error(`pages-smoke-matrix: ${m}`); process.exit(2); };
  if (!STAGES.includes(stage)) usage(`--stage must be one of ${STAGES.join(", ")}`);
  if (modes.length !== 1) usage("give exactly one of --project <name>, --apex or --local");
  const refused = modes[0] === "--apex" ? apexProblem(base) : targetProblem(base, { project: arg("--project"), local: modes[0] === "--local" });
  if (refused) usage(`refusing target: ${refused}`);
  if (wwwExpectation(base, MATRIX.rows[0])) {
    console.log(`www host: every row is judged by the www rule (${MATRIX.www.status} to the same path and query on https://${MATRIX.hosts.apex}); --stage ${stage} is not applied`);
  }
  const rows = await runMatrix(base, stage);
  for (const r of rows) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.id.padEnd(15)} ${r.owner.padEnd(6)} ${r.req}${r.ok ? "" : "  →  " + r.problem}`);
  process.exit(rows.every((r) => r.ok) ? 0 : 1);
}
