#!/usr/bin/env node
// Every open issue carries exactly one of six labels that say who must act (#1728).
//
//   node scripts/label-audit.mjs                    read all open issues with `gh api` (GET only)
//   node scripts/label-audit.mjs --from <file>      read them from a file: a JSON array of issues, or of pages
//   node scripts/label-audit.mjs --json             print the result as JSON
//
// It changes nothing. Exit 0: no violation. Exit 1: violations. Exit 2: the
// issues could not be read completely, which is never reported as "none".
// The meaning of each label is in docs/process/issue-labels.md.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = "DeFiScoring/website";
export const LABELS = Object.freeze(["ready", "blocked: owner", "blocked: hold", "blocked: pr", "blocked: external", "blocked: licence"]);
const PAGE = 100;

/** Pure. issues: open items as GitHub lists them. A pull request is not an issue and is left out. */
export function audit(issues) {
  if (!Array.isArray(issues)) throw new Error("the issues are not a list");
  const seen = new Set(), counts = Object.fromEntries(LABELS.map((l) => [l, 0])), violations = [];
  let pulls = 0;
  for (const i of issues) {
    if (!Number.isInteger(i?.number) || !Array.isArray(i.labels)) throw new Error("an entry is not an issue with a number and labels");
    if (i.state !== undefined && i.state !== "open") throw new Error(`#${i.number} is ${i.state}; give open issues only`);
    if (seen.has(i.number)) continue;   // the list can shift between two pages
    seen.add(i.number);
    if (i.pull_request) { pulls++; continue; }
    const has = i.labels.map((l) => (typeof l === "string" ? l : l?.name)).filter((l) => LABELS.includes(l));
    for (const l of has) counts[l]++;
    if (has.length !== 1) violations.push({ number: i.number, title: String(i.title ?? ""), labels: has });
  }
  return { issues: seen.size - pulls, pulls, counts, violations };
}

/** Reads every page with an injected get(path) that returns parsed JSON. `expected` is the repository's own count of open items, or null. */
export function readAll(get, { maxPages = 100 } = {}) {
  const before = get(`repos/${REPO}`)?.open_issues_count;
  if (!Number.isInteger(before)) throw new Error("the number of open items could not be read");
  const all = [];
  for (let p = 1; ; p++) {
    if (p > maxPages) throw new Error(`more than ${maxPages} pages`);
    const page = get(`repos/${REPO}/issues?state=open&sort=created&direction=asc&per_page=${PAGE}&page=${p}`);
    if (!Array.isArray(page)) throw new Error(`page ${p} is not a list`);
    all.push(...page);
    if (page.length < PAGE) break;
  }
  // Issues open and close while this reads. A page that went missing is a much larger gap.
  const got = new Set(all.map((i) => i.number)).size;
  if (Math.abs(got - before) > 10) throw new Error(`${got} open items read, but the repository counts ${before}`);
  return all;
}

export function render(r) {
  const out = [`${r.issues} open issue(s) read (${r.pulls} pull request(s) left out)`, ...LABELS.map((l) => `  ${String(r.counts[l]).padStart(4)}  ${l}`), `${r.violations.length} violation(s)`];
  for (const v of r.violations) out.push(`  #${v.number}  ${v.labels.length ? v.labels.join(" + ") : "none of the six labels"}  ${v.title.replace(/[\r\n]+/g, " ").slice(0, 90)}`);
  return out.join("\n");
}

const ghGet = (p) => JSON.parse(execFileSync("gh", ["api", "--method", "GET", p], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }));

export function main(argv, { get = ghGet, log = console.log, err = console.error } = {}) {
  let from = null, json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--from" && argv[i + 1]) from = argv[++i];
    else if (argv[i] === "--json") json = true;
    else { err("usage: label-audit.mjs [--from <file>] [--json]"); return 2; }
  }
  try {
    const issues = from ? JSON.parse(fs.readFileSync(from, "utf8")).flat() : readAll(get);
    if (!issues.length) throw new Error("no open issue was read");
    const r = audit(issues);
    log(json ? JSON.stringify(r, null, 2) : render(r));
    return r.violations.length ? 1 : 0;
  } catch (e) {
    err(`label-audit: not complete: ${String(e?.message || e).split("\n")[0]}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
