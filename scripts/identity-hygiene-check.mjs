#!/usr/bin/env node
// Identity hygiene check (#237). Pattern matching only, no AI (#101).
//
// Fails when an added or changed line introduces an email address, an EVM
// address or an internal hostname that is not a documented synthetic value.
// It only looks at lines a change adds, so lines already in the tree are never
// listed here: the designated owner reviews those privately.
//
// The report names file, line and kind. It never prints the matched value, so
// a CI log cannot republish what the check caught.
//
//   node scripts/identity-hygiene-check.mjs                 diff of HEAD against origin/main
//   node scripts/identity-hygiene-check.mjs --base <ref>    diff of HEAD against <ref> (merge base)
//
// Exit 0: nothing found. Exit 1: findings. Exit 2: usage or git error.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const MARKER = "identity-hygiene: public-contract";

// RFC 2606 / RFC 6761 reserved names: safe for examples by definition.
const RESERVED_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const EVM = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const INTERNAL_HOST = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|corp|intranet|lan)\b/gi;

const SKIP_FILE = /(^|\/)(node_modules|\.git)\/|(^|\/)package-lock\.json$|\.(png|jpe?g|gif|webp|ico|svg|pdf|woff2?|ttf|otf|zip|gz)$/i;

/** A synthetic EVM address: one repeated byte (0x1111…, 0x0000…). */
export function isSyntheticAddress(a) {
  const hex = a.slice(2).toLowerCase();
  return /^(..)\1{19}$/.test(hex);
}

export function loadAllowlist(file = new URL("./identity-hygiene-allowlist.json", import.meta.url)) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  return validateAllowlist(raw);
}

/** Every entry needs value, kind and reason; anything else is refused. */
export function validateAllowlist(raw) {
  const errors = [];
  const entries = Array.isArray(raw?.entries) ? raw.entries : null;
  if (!entries) errors.push("allowlist: entries[] missing");
  for (const [i, e] of (entries || []).entries()) {
    if (!e || typeof e.value !== "string" || !e.value) errors.push(`entry ${i}: value missing`);
    if (!["email", "evm_address", "internal_host"].includes(e?.kind)) errors.push(`entry ${i}: kind must be email, evm_address or internal_host`);
    if (!e || typeof e.reason !== "string" || e.reason.trim().length < 10) errors.push(`entry ${i}: reason missing`);
  }
  if (errors.length) { const err = new Error(errors.join("; ")); err.code = "bad_allowlist"; throw err; }
  return new Set(entries.map((e) => `${e.kind}:${e.value.toLowerCase()}`));
}

/** lines: [{ file, line, text }]. Returns [{ file, line, kind }], never the value. */
export function scanLines(lines, allow = new Set()) {
  const out = [];
  for (const { file, line, text } of lines) {
    if (SKIP_FILE.test(file)) continue;
    const marked = text.includes(MARKER);
    for (const m of text.matchAll(EMAIL)) {
      if (RESERVED_DOMAIN.test(m[1]) || allow.has(`email:${m[0].toLowerCase()}`)) continue;
      out.push({ file, line, kind: "email" });
    }
    for (const m of text.matchAll(EVM)) {
      if (isSyntheticAddress(m[0]) || marked || allow.has(`evm_address:${m[0].toLowerCase()}`)) continue;
      out.push({ file, line, kind: "evm_address" });
    }
    for (const m of text.matchAll(INTERNAL_HOST)) {
      if (allow.has(`internal_host:${m[0].toLowerCase()}`)) continue;
      out.push({ file, line, kind: "internal_host" });
    }
  }
  return out;
}

/** Parse `git diff -U0` output into the added lines with their new line numbers. */
export function addedLines(diff) {
  const lines = [];
  let file = null, n = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) { file = l.slice(4).replace(/^b\//, ""); if (file === "/dev/null") file = null; continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { n = Number(h[1]); continue; }
    if (file && l.startsWith("+") && !l.startsWith("+++")) { lines.push({ file, line: n, text: l.slice(1) }); n++; }
  }
  return lines;
}

export function report(findings) {
  if (!findings.length) return "identity-hygiene: no email, address or internal host added outside the allowlist.";
  const rows = findings.map((f) => `  ${f.file}:${f.line}  ${f.kind}`);
  return [
    `identity-hygiene: ${findings.length} finding(s) on added lines (values not shown):`,
    ...rows,
    "Replace with a synthetic value (reserved domain such as example.com, or a repeated-byte address such as 0x1111…),",
    `mark a public contract address with "${MARKER}" on the same line, or ask the designated owner to review it privately.`,
  ].join("\n");
}

function main(argv) {
  const i = argv.indexOf("--base");
  const base = i >= 0 ? argv[i + 1] : "origin/main";
  if (!base) { console.error("usage: identity-hygiene-check.mjs [--base <ref>]"); return 2; }
  let diff;
  try {
    diff = execFileSync("git", ["diff", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=AMR", `${base}...HEAD`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  } catch (e) { console.error("identity-hygiene: git diff failed: " + (e.stderr || e.message).toString().split("\n")[0]); return 2; }
  let allow;
  try { allow = loadAllowlist(); } catch (e) { console.error("identity-hygiene: " + e.message); return 2; }
  const findings = scanLines(addedLines(diff), allow);
  console.log(report(findings));
  return findings.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) process.exit(main(process.argv.slice(2)));
