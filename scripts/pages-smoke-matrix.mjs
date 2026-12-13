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
// Exit: 0 every row as expected, 1 a row differs, 2 usage or refused target.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { targetProblem } from "./verify-pages-target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MATRIX = JSON.parse(fs.readFileSync(path.join(ROOT, "docs/pages-smoke-matrix.json"), "utf8"));
export const STAGES = ["worker_today", "pages_unbound", "pages_bound"];

// A row passes only on the answer it states. There is no "anything but
// api_not_bound" form: an error page, a redirect or a page served in place of
// the API all differ from a stated status and content type.
export function judge(expect, status, type, body) {
  const json = (() => { try { return JSON.parse(body); } catch { return null; } })();
  if ("not_status" in expect) return status === expect.not_status ? `got ${status}` : null;
  if (!Number.isInteger(expect.status)) return "the matrix states no status for this stage";
  const got = `${status}${type ? " " + type : ""}`;
  if (status !== expect.status) return `expected ${expect.status}${expect.type ? " " + expect.type : ""}, got ${got}`;
  if (expect.type && type !== expect.type) return `expected ${expect.type}, got ${type || "no content-type"}`;
  if (expect.error && json?.error !== expect.error) return `expected error ${expect.error}, got ${body.slice(0, 80)}`;
  return null;
}

export function apexProblem(base) {
  let u; try { u = new URL(base); } catch { return "not a URL"; }
  const hosts = Object.values(MATRIX.hosts);
  return u.protocol === "https:" && !u.port && u.pathname === "/" && !u.search && !u.username && hosts.includes(u.hostname)
    ? null : `--apex accepts only https://${hosts.join(" or https://")}`;
}

export async function runMatrix(base, stage, { tries = 3 } = {}) {
  const rows = [];
  for (const row of MATRIX.rows) {
    let problem = null, status = null;
    for (let i = 0; i < tries; i++) {
      try {
        const res = await fetch(base + row.path, { method: row.method, redirect: "manual", signal: AbortSignal.timeout(10000) });
        const body = row.method === "HEAD" ? "" : await res.text();
        status = res.status;
        problem = judge(row[stage], res.status, (res.headers.get("content-type") || "").split(";")[0], body);
        const transient = res.status >= 500 && !(res.status === 503 && /api_not_bound/.test(body)) && row[stage].status !== res.status;
        if (!transient) break;
      } catch (e) { problem = e.message; }
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
    rows.push({ id: row.id, req: `${row.method} ${row.path}`, owner: row.owner, status, ok: !problem, problem });
  }
  return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] ?? "" : ""; };
  const base = arg("--base").replace(/\/+$/, ""), stage = arg("--stage");
  const modes = ["--project", "--apex", "--local"].filter((m) => argv.includes(m));
  const usage = (m) => { console.error(`pages-smoke-matrix: ${m}`); process.exit(2); };
  if (!STAGES.includes(stage)) usage(`--stage must be one of ${STAGES.join(", ")}`);
  if (modes.length !== 1) usage("give exactly one of --project <name>, --apex or --local");
  const refused = modes[0] === "--apex" ? apexProblem(base) : targetProblem(base, { project: arg("--project"), local: modes[0] === "--local" });
  if (refused) usage(`refusing target: ${refused}`);
  const rows = await runMatrix(base, stage);
  for (const r of rows) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.id.padEnd(15)} ${r.owner.padEnd(6)} ${r.req}${r.ok ? "" : "  →  " + r.problem}`);
  process.exit(rows.every((r) => r.ok) ? 0 : 1);
}
