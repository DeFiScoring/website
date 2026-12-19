// Security and trust page register (#541).
//
// _data/trust_register.json holds every statement the trust page may show,
// one or more confirmation rows per statement, and the processor list. This
// module checks it:
//
//   - a statement with text and no confirmation row fails;
//   - a code/config/test/doc confirmation names a file in the repository, and
//     the text after '#' must still occur in it, so it is re-checked every run;
//   - an owner confirmation counts only between attested_at and review_by, and
//     review_by may be at most attestation_max_days after attested_at; past
//     review_by the run fails;
//   - a processor needs a name, a purpose and the data it receives;
//   - every outbound call site in worker/ (CALL_SITES in
//     worker/lib/evidence.js, itself enforced by test/evidence-types.mjs) and
//     every external origin in the browser Content-Security-Policy maps to a
//     processor row, so a new third party cannot be added undisclosed. The
//     scan in scripts/outbound-call-sites.mjs counts fetch(), an injected
//     fetchImpl() and transport-wrapper callers; a scanned site missing from
//     CALL_SITES fails here as well;
//   - every literal https host in worker/ is a processor host or a listed
//     link-only host;
//   - published text has no certification, audit, uptime, compliance,
//     encryption or isolation wording and no internal names;
//   - a footer entry with an empty link fails;
//   - privacy.md section 5 differs from the processor list only as recorded
//     in privacy_policy_drift, and a recorded difference that no longer
//     exists must be removed (the list only shrinks).
//
// Usage:
//   node scripts/trust-register.mjs                 check, print problems
//   node scripts/trust-register.mjs --record        rewrite docs/trust/confirmation-record.md
//   node scripts/trust-register.mjs --today YYYY-MM-DD
//
// Pure functions are exported for test/trust-register.mjs.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as yaml from "js-yaml";
import { scanCallSites } from "./outbound-call-sites.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REGISTER = "_data/trust_register.json";
export const RECORD = "docs/trust/confirmation-record.md";

const DAY = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const KINDS = ["code", "config", "test", "doc", "owner"];

// Wording that #541 keeps off the page. "unconfirmed" covers claims the
// research reports suggested but nobody has verified (encryption, isolation).
export const WORDING = [
  ["certification", /\b(certif\w*|soc\s?2|iso\s?27001|pci[\s-]?dss|penetration[\s-]test\w*|pen[\s-]?test\w*)\b/i],
  ["audit", /\baudit(ed|s|ing)?\b/i],
  ["uptime", /\b(uptime|always[\s-]on|high[\s-]availability)\b|\d+(\.\d+)?\s?%/i],
  ["compliance", /\b(complian\w*|regulator\w*)\b/i],
  ["strength", /\b(bank[\s-]grade|military[\s-]grade|industry[\s-]standard|institutional[\s-]grade|unbreakable|fully secure|guarantee\w*)\b/i],
  ["unconfirmed", /\b(encrypt\w*|isolat\w*|zero[\s-]knowledge|end[\s-]to[\s-]end)\b/i],
];
// Names that would help an attacker map the deployment.
export const INTERNAL = [
  ["env-name", /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/],
  ["internal-host", /\b[\w-]+\.(workers\.dev|internal|local|invalid)\b/i],
  ["source-path", /\b[\w-]+\/[\w./-]+\.(js|mjs|cjs|json|jsonc|toml|sql)\b/],
  ["tooling", /\bwrangler\b/i],
];

function problem(code, msg, where) { return { code, msg, ...(where ? { where } : {}) }; }
const isDate = (s) => typeof s === "string" && DATE_RE.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
const days = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / DAY);

// ---------------------------------------------------------------- inputs

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

// Literal external hosts in worker/ code, ignoring comment lines. A template
// prefix such as `${chain.alchemy}.g.alchemy.com` yields g.alchemy.com.
export function workerHosts(root = ROOT) {
  const hosts = new Map();
  for (const f of walk(path.join(root, "worker")).filter((f) => /\.(m?js)$/.test(f))) {
    const rel = path.relative(root, f).split(path.sep).join("/");
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
      for (const m of line.matchAll(/https?:\/\/(?:\$\{[^}]+\}\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})(?![a-z0-9.-]*@)/gi)) {
        const h = m[1].toLowerCase();
        if (!hosts.has(h)) hosts.set(h, `${rel}:${i + 1}`);
      }
    });
  }
  return hosts;
}

// External origins per CSP fetch directive. Wildcard sources (https:, wss:)
// cannot be mapped to a processor and are reported as such.
export function cspOrigins(csp) {
  const origins = new Map();
  const wildcards = [];
  for (const d of csp.split(";").map((s) => s.trim()).filter(Boolean)) {
    const [name, ...srcs] = d.split(/\s+/);
    for (const s of srcs) {
      const m = /^https?:\/\/([^/:]+)/i.exec(s);
      if (m) { if (!origins.has(m[1])) origins.set(m[1], name); }
      else if (/^(https?|wss?):$/i.test(s) || s === "*") wildcards.push(`${name} ${s}`);
    }
  }
  return { origins, wildcards };
}

export function footerEmptyLinks(footerYaml) {
  const data = yaml.load(footerYaml) || {};
  const empty = [];
  for (const [group, items] of Object.entries(data)) {
    if (!Array.isArray(items)) continue;
    for (const it of items) if (it && typeof it === "object" && "name" in it && !(typeof it.link === "string" && it.link.trim())) empty.push(`${group}: ${it.name}`);
  }
  return empty;
}

// Names in privacy.md section 5 bullets ("**Label:** A, B (detail), C.").
export function privacyProcessorNames(md) {
  const sec = /^## 5\.[^\n]*\n([\s\S]*?)(?=^## \d)/m.exec(md);
  if (!sec) return null;
  const names = [];
  for (const line of sec[1].split("\n")) {
    const m = /^-\s*\*\*[^*]+\*\*\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const head = m[1].replace(/\([^)]*\)/g, "").split(/[.—]|\s+for\s+/)[0];
    for (const n of head.split(",")) { const t = n.trim(); if (t) names.push(t); }
  }
  return names;
}

export async function loadContext(root = ROOT) {
  const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
  const { CALL_SITES } = await import(pathToFileURL(path.join(root, "worker/lib/evidence.js")).href);
  const { CSP } = await import(pathToFileURL(path.join(root, "worker/lib/edge-headers.js")).href);
  return {
    root,
    callSites: Object.keys(CALL_SITES),
    scannedSites: [...scanCallSites(root)],
    csp: CSP,
    hosts: workerHosts(root),
    footer: read("_data/footer.yml"),
    privacy: read("privacy.md"),
    fileText: (rel) => { const p = path.join(root, rel); return fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p, "utf8") : null; },
  };
}

// ---------------------------------------------------------------- checks

export function lintText(text) {
  const hits = [];
  for (const [cls, re] of WORDING) { const m = re.exec(text); if (m) hits.push({ cls, match: m[0], kind: "wording" }); }
  for (const [cls, re] of INTERNAL) { const m = re.exec(text); if (m) hits.push({ cls, match: m[0], kind: "internal" }); }
  return hits;
}

function confirmationHolds(c, ctx, today, maxDays, problems, where) {
  if (!KINDS.includes(c.kind)) { problems.push(problem("confirmation-kind", `unknown confirmation kind ${JSON.stringify(c.kind)}`, where)); return false; }
  if (c.kind === "owner") {
    if (c.attested_at == null) return false;                     // pending, not an error
    if (!isDate(c.attested_at) || !isDate(c.review_by)) { problems.push(problem("attestation-invalid", "owner attestation needs attested_at and review_by as YYYY-MM-DD", where)); return false; }
    if (days(c.attested_at, c.review_by) > maxDays) { problems.push(problem("attestation-too-long", `review_by is more than ${maxDays} days after attested_at`, where)); return false; }
    if (days(today, c.review_by) < 0) { problems.push(problem("attestation-expired", `owner attestation passed its review date ${c.review_by}`, where)); return false; }
    return true;
  }
  const ref = String(c.ref || "");
  const hash = ref.indexOf("#");
  const file = hash < 0 ? ref : ref.slice(0, hash);
  const needle = hash < 0 ? null : ref.slice(hash + 1);
  const text = file ? ctx.fileText(file) : null;
  if (text == null) { problems.push(problem("confirmation-ref-missing", `${c.kind} confirmation names ${JSON.stringify(file)}, which does not exist`, where)); return false; }
  if (needle && !text.includes(needle)) { problems.push(problem("confirmation-ref-missing", `${file} no longer contains ${JSON.stringify(needle)}`, where)); return false; }
  return true;
}

function processorAttested(p, today, maxDays, problems) {
  const a = p.owner_attested;
  if (a == null) return false;
  if (!isDate(a)) { problems.push(problem("attestation-invalid", `processor ${p.id}: owner_attested must be YYYY-MM-DD`, p.id)); return false; }
  if (days(a, today) > maxDays) { problems.push(problem("attestation-expired", `processor ${p.id}: attested ${a}, more than ${maxDays} days ago`, p.id)); return false; }
  return true;
}

/**
 * Check the register against the repository. Returns
 * { problems, statements, processors, page } where statements/processors carry
 * a `status` and `page.publishable` says whether the page may be published.
 */
export function checkRegister(reg, ctx, { today } = {}) {
  today = today || new Date().toISOString().slice(0, 10);
  const problems = [];
  const maxDays = Number(reg.attestation_max_days) || 180;

  // Statements
  const seen = new Set();
  const statements = (reg.statements || []).map((s) => {
    const where = s.id || "(statement without id)";
    if (!s.id) problems.push(problem("statement-id", "a statement has no id", where));
    else if (seen.has(s.id)) problems.push(problem("statement-duplicate", `statement id ${s.id} is used twice`, where));
    seen.add(s.id);
    if (s.text == null) {
      if (!s.pending) problems.push(problem("statement-empty", "a statement with no text must say why in `pending`", where));
      return { ...s, status: "pending-decision" };
    }
    for (const h of lintText(s.text)) problems.push(problem(h.kind === "wording" ? `wording-${h.cls}` : "internal-name", `${JSON.stringify(h.match)} (${h.cls}) is not allowed in published text`, where));
    const confs = Array.isArray(s.confirmations) ? s.confirmations : [];
    if (!confs.length) { problems.push(problem("statement-unconfirmed", "statement has no confirmation row", where)); return { ...s, status: "unconfirmed" }; }
    const holds = confs.map((c) => confirmationHolds(c, ctx, today, maxDays, problems, where));
    const ownerPending = confs.some((c, i) => c.kind === "owner" && !holds[i] && c.attested_at == null);
    const status = holds.every(Boolean) ? "confirmed" : ownerPending && holds.every((h, i) => h || confs[i].kind === "owner") ? "pending-owner" : "failed";
    return { ...s, status };
  });

  // Processors
  const ids = new Set();
  const mapped = new Map();
  const hostOwners = [];
  const processors = (reg.processors || []).map((p) => {
    const where = p.id || p.name || "(processor)";
    for (const f of ["id", "name", "purpose", "data"]) if (!(typeof p[f] === "string" && p[f].trim())) problems.push(problem("processor-incomplete", `processor ${where} has no ${f}`, where));
    if (p.id && ids.has(p.id)) problems.push(problem("processor-duplicate", `processor id ${p.id} is used twice`, where));
    ids.add(p.id);
    for (const f of ["name", "purpose", "data"]) for (const h of lintText(String(p[f] || ""))) problems.push(problem(h.kind === "wording" ? `wording-${h.cls}` : "internal-name", `${JSON.stringify(h.match)} (${h.cls}) is not allowed in published text (processor ${f})`, where));
    for (const cs of p.call_sites || []) {
      if (mapped.has(cs)) problems.push(problem("egress-duplicate", `${cs} is mapped to both ${mapped.get(cs)} and ${p.id}`, where));
      mapped.set(cs, p.id);
    }
    for (const h of [...(p.hosts || []), ...(p.browser_hosts || [])]) hostOwners.push([h.toLowerCase(), p.id]);
    const attested = processorAttested(p, today, maxDays, problems);
    return { ...p, status: attested ? "attested" : "pending-owner" };
  });
  for (const n of reg.not_processors || []) {
    if (!n.reason) problems.push(problem("egress-reason", `${n.call_site} is listed as not a processor without a reason`, n.call_site));
    if (mapped.has(n.call_site)) problems.push(problem("egress-duplicate", `${n.call_site} is both a processor call site and not a processor`, n.call_site));
    mapped.set(n.call_site, null);
  }

  // Egress: Worker call sites. The scan (when given) catches a site that was
  // never classified, e.g. a new injected fetchImpl() call.
  const classified = new Set(ctx.callSites);
  for (const cs of ctx.scannedSites || []) if (!classified.has(cs)) problems.push(problem("egress-unclassified", `outbound call site ${cs} is not classified in CALL_SITES (worker/lib/evidence.js)`, cs));
  const sites = new Set([...ctx.callSites, ...(ctx.scannedSites || [])]);
  for (const cs of sites) if (!mapped.has(cs)) problems.push(problem("egress-undisclosed", `outbound call site ${cs} is not mapped to a processor row`, cs));
  for (const cs of mapped.keys()) if (!sites.has(cs)) problems.push(problem("egress-stale", `${cs} is mapped but is no longer an outbound call site`, cs));

  // Egress: browser CSP
  const { origins, wildcards } = cspOrigins(ctx.csp);
  const owns = (host) => hostOwners.find(([h]) => host === h || host.endsWith("." + h));
  for (const [host, dir] of origins) if (!owns(host)) problems.push(problem("browser-egress-undisclosed", `${dir} allows ${host}, which no processor row lists`, host));

  // Literal hosts in worker/
  const linkOnly = new Set(((reg.link_only_hosts || {}).hosts || []).map((h) => h.toLowerCase()));
  for (const [host, at] of ctx.hosts) if (!owns(host) && !linkOnly.has(host)) problems.push(problem("host-undisclosed", `${host} (${at}) is neither a processor host nor a listed link-only host`, host));
  for (const h of linkOnly) if (!ctx.hosts.has(h)) problems.push(problem("host-stale", `link-only host ${h} no longer appears in worker/`, h));

  // Footer
  for (const e of footerEmptyLinks(ctx.footer)) problems.push(problem("footer-empty-link", `footer entry "${e}" has no link; the footer promises nothing that has not shipped`, e));

  // Privacy policy section 5 against the processor list (ratchet)
  const drift = reg.privacy_policy_drift || {};
  const names = privacyProcessorNames(ctx.privacy);
  if (!names) problems.push(problem("privacy-unparsed", "privacy.md section 5 could not be read"));
  else {
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const known = new Map();
    for (const p of processors) for (const n of p.privacy_names || []) known.set(norm(n), p.id);
    const listedNotCalled = names.filter((n) => !known.has(norm(n)));
    const listedIds = new Set(names.map((n) => known.get(norm(n))).filter(Boolean));
    const calledNotListed = processors.filter((p) => !listedIds.has(p.id)).map((p) => p.id);
    const cmp = (actual, recorded, label) => {
      const rec = new Set(recorded || []);
      for (const a of actual) if (!rec.has(a)) problems.push(problem("privacy-drift-new", `${label}: ${a} (not recorded in privacy_policy_drift)`, a));
      for (const r of rec) if (!actual.includes(r)) problems.push(problem("privacy-drift-resolved", `${label}: ${r} is recorded but no longer differs; remove it from privacy_policy_drift`, r));
    };
    cmp(listedNotCalled, drift.listed_but_not_called, "listed in privacy.md but not a processor");
    cmp(calledNotListed, drift.called_but_not_listed, "processor not listed in privacy.md");
  }

  // Page
  const review = reg.owner_review || {};
  if (review.approved_at != null && !isDate(review.approved_at)) problems.push(problem("approval-invalid", "owner_review.approved_at must be YYYY-MM-DD"));
  if (review.approved_at && !isDate(review.security_review_at)) problems.push(problem("approval-without-security-review", "the page cannot be approved before a security review of its text is recorded"));
  const page = {
    approved_at: review.approved_at || null,
    // A partial processor list would make the "providers listed under
    // Processors" statement untrue, so every row must be attested.
    publishable: !!review.approved_at && isDate(review.security_review_at) && statements.some((s) => s.status === "confirmed") &&
      processors.every((p) => p.status === "attested") && problems.length === 0,
    wildcards,
  };
  return { problems, statements, processors, page };
}

// ---------------------------------------------------------------- record

const STATUS_TEXT = {
  confirmed: "confirmed",
  "pending-owner": "code confirmed; owner attestation pending",
  "pending-decision": "owner decision pending; left out",
  unconfirmed: "**no confirmation: fails**",
  failed: "**confirmation broken: fails**",
};

export function renderRecord(reg, result, ctx) {
  // Markdown table cell: escape backslashes first, then the column separator,
  // so a trailing backslash cannot un-escape the pipe that follows it.
  const esc = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
  const L = [];
  L.push("# Security and trust page: confirmation record (#541)", "");
  L.push(`Generated by \`node scripts/trust-register.mjs --record\` from \`${REGISTER}\`; \`test/trust-register.mjs\` fails if this file is out of date. Evaluated as of ${reg.reviewed_at}. Do not edit by hand.`, "");
  const pub = result.page.publishable;
  L.push(`**Page status: ${pub ? "publishable" : "not publishable"}.** Owner approval: ${result.page.approved_at || "not given"}. Security review of the text: ${(reg.owner_review || {}).security_review_at || "not recorded"}.`, "");
  L.push("## Statements", "", "| Id | Section | Statement | Confirmations | Status |", "|---|---|---|---|---|");
  for (const s of result.statements) {
    const conf = (s.confirmations || []).map((c) => c.kind === "owner" ? `owner: ${c.ref} (${c.attested_at ? `attested ${c.attested_at}, review by ${c.review_by}` : "not attested"})` : `${c.kind}: \`${c.ref}\``).join("<br>") || "—";
    L.push(`| ${s.id} | ${esc(s.section)} | ${esc(s.text ?? s.pending)} | ${esc(conf)} | ${STATUS_TEXT[s.status]} |`);
  }
  L.push("", "## Processors", "", "| Processor | Purpose | Data received | Worker call sites | Browser origins | Owner attested |", "|---|---|---|---|---|---|");
  for (const p of result.processors) L.push(`| ${esc(p.name)} | ${esc(p.purpose)} | ${esc(p.data)} | ${(p.call_sites || []).length} | ${esc((p.browser_hosts || []).join(", ") || "—")} | ${p.owner_attested || "no"} |`);
  const mappedCount = (reg.processors || []).reduce((n, p) => n + (p.call_sites || []).length, 0);
  L.push("", "## Egress coverage", "");
  L.push(`- Worker outbound call sites: ${ctx.callSites.length} (from \`worker/lib/evidence.js\` CALL_SITES; the scan counts \`fetch()\`, an injected \`fetchImpl()\` and transport-wrapper callers). ${mappedCount} map to a processor, ${(reg.not_processors || []).length} are not processors:`);
  for (const n of reg.not_processors || []) L.push(`  - \`${n.call_site}\`: ${n.reason}`);
  L.push(`- Browser origins in the Content-Security-Policy: ${cspOrigins(ctx.csp).origins.size}, each mapped to a processor.`);
  if (result.page.wildcards.length) L.push(`- Wildcard sources that cannot be mapped to a processor: ${result.page.wildcards.map((w) => `\`${w}\``).join(", ")}. A page loading an image or opening a socket there reaches a host this list does not name. The page text says nothing about these.`);
  L.push(`- Literal hosts in \`worker/\` code: ${ctx.hosts.size}; each is a processor host or one of ${((reg.link_only_hosts || {}).hosts || []).length} link-only hosts (links, schema identifiers, documentation).`);
  const d = reg.privacy_policy_drift || {};
  L.push("", "## Privacy policy section 5 against this list", "");
  L.push(`- Listed in privacy.md, not called: ${(d.listed_but_not_called || []).join(", ") || "none"}.`);
  L.push(`- Called, not listed in privacy.md: ${(d.called_but_not_listed || []).join(", ") || "none"}.`);
  L.push("- privacy.md is legal text. It changes only after owner review (#544), and then renders from the same file. Until then this list may only shrink.");
  L.push("", "## Problems", "");
  if (result.problems.length) for (const p of result.problems) L.push(`- \`${p.code}\` ${p.msg}`); else L.push("None.");
  L.push("");
  return L.join("\n");
}

// ---------------------------------------------------------------- CLI

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const ti = args.indexOf("--today");
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, REGISTER), "utf8"));
  const ctx = await loadContext();
  if (args.includes("--record")) {
    const r = checkRegister(reg, ctx, { today: reg.reviewed_at });
    fs.writeFileSync(path.join(ROOT, RECORD), renderRecord(reg, r, ctx));
    console.log(`wrote ${RECORD}`);
  }
  const r = checkRegister(reg, ctx, { today: ti >= 0 ? args[ti + 1] : undefined });
  for (const p of r.problems) console.log(`FAIL  ${p.code}  ${p.msg}`);
  const c = (st) => r.statements.filter((s) => s.status === st).length;
  console.log(`${r.statements.length} statements: ${c("confirmed")} confirmed, ${c("pending-owner")} pending owner, ${c("pending-decision")} pending decision; ${r.processors.length} processors; page ${r.page.publishable ? "publishable" : "not publishable"}; ${r.problems.length} problem(s)`);
  process.exit(r.problems.length ? 1 : 0);
}
