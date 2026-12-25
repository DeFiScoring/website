#!/usr/bin/env node
// Compare two filled-in look-through review forms (#749).
//   node scripts/validation/lookthrough-review.mjs <form-1.csv> <form-2.csv>
// Form and rules: docs/validation/lookthrough-review/review-pack.md.
//
// Differences are listed, never averaged or settled. The script cannot know who
// filled in a form, so its result always says that independence is unconfirmed.
// Exit: 0 compared, 1 a form cannot be used, 2 usage.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as D from "../../worker/lib/decimal.js";
import { VALUE_KINDS, DEPENDENCY_KINDS, compareMappings } from "../../worker/lib/lookthrough-graph.js";

export const COLUMNS = ["from", "to", "kind", "state", "rate", "share", "fee_rate", "unresolved_value", "note"];
export const HOLDINGS = ["ast_eth", "ast_wrapeth", "ast_vshare", "ast_weth_b", "ast_usdc", "ast_xrep"];
const SERVICES = ["custodian", "price_feed", "bridge_operator", "administrator"];

function cells(line) {
  const out = [""]; let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted && c === '"' && line[i + 1] === '"') { out[out.length - 1] += '"'; i++; }
    else if (c === '"') quoted = !quoted;
    else if (c === "," && !quoted) out.push("");
    else out[out.length - 1] += c;
  }
  return quoted ? null : out.map((x) => x.trim());
}

/** One form as a mapping, or every problem in it. An empty form is not an opinion. */
export function readForm(text, reviewer) {
  const problems = [], claims = [], unresolved = new Map(), seen = new Set();
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if ((cells(lines[0]) ?? []).join() !== COLUMNS.join()) return { ok: false, problems: [{ line: 1, problem: "the columns are not those of the form" }] };
  lines.slice(1).forEach((line, i) => {
    const at = i + 2, bad = (problem) => problems.push({ line: at, problem });
    if (!line.trim()) return;
    const row = cells(line);
    if (!row || row.length !== COLUMNS.length) return bad("the row does not have nine cells");
    const r = Object.fromEntries(COLUMNS.map((c, k) => [c, row[k]]));
    if (!COLUMNS.slice(1).some((c) => r[c])) return; // a line left as printed
    if (!HOLDINGS.includes(r.from)) return bad("`from` is not a holding of the portfolio");
    const amount = (c, max) => {
      if (r[c] === "") return null;
      if (!D.isDecimal(r[c]) || D.cmp(r[c], "0") < 0 || (max && D.cmp(r[c], max) > 0)) { bad(`\`${c}\` is not a number in its range`); return null; }
      return D.normalize(r[c]);
    };
    const left = amount("unresolved_value"), rate = amount("rate"), share = amount("share", "1"), fee = amount("fee_rate", "1");
    if (left !== null) {
      if (unresolved.has(r.from)) bad("`unresolved_value` is given twice for one holding");
      unresolved.set(r.from, left);
    }
    if (!r.to && !r.kind && !r.state) { if (left === null) bad("the row names no link and no unresolved value"); return; }
    const value = VALUE_KINDS.includes(r.kind);
    if (!value && !DEPENDENCY_KINDS.includes(r.kind)) return bad("`kind` is not one of the listed kinds");
    if (!(value ? HOLDINGS : SERVICES).includes(r.to) || r.to === r.from) return bad("`to` does not fit the kind");
    if (!["verified", "disputed"].includes(r.state)) return bad("`state` is not verified or disputed");
    if (value && rate === null) return bad("a link with value behind it needs a `rate`");
    if (!value && (rate ?? share ?? fee) !== null) return bad("a dependency has no rate, share or fee");
    const key = `${r.from}>${r.to}:${r.kind}`;
    if (seen.has(key)) return bad("the same link is listed twice");
    seen.add(key);
    // A share of 1 and a fee of 0 are what an empty cell means.
    claims.push({ from: r.from, to: r.to, kind: r.kind, state: r.state, ...(rate !== null ? { rate } : {}),
      ...(share !== null && share !== "1" ? { share } : {}), ...(fee !== null && fee !== "0" ? { fee_rate: fee } : {}) });
  });
  if (!problems.length && !claims.length && !unresolved.size) problems.push({ line: 1, problem: "the form is empty" });
  if (problems.length) return { ok: false, problems };
  return { ok: true, mapping: { reviewer, claims, unresolved: [...unresolved].filter(([, v]) => v !== "0").map(([at, value]) => ({ at, value })) } };
}

export function compareForms(textA, textB, [a, b]) {
  const A = readForm(textA, a), B = readForm(textB, b);
  if (!A.ok || !B.ok) return { ok: false, problems: { ...(A.ok ? {} : { [a]: A.problems }), ...(B.ok ? {} : { [b]: B.problems }) } };
  const c = compareMappings(A.mapping, B.mapping);
  // The totals can match while the holdings differ, so each holding is compared too.
  const of = (m, at) => m.unresolved.find((u) => u.at === at)?.value ?? "0";
  const unresolved_differs = HOLDINGS.filter((h) => of(A.mapping, h) !== of(B.mapping, h)).map((h) => ({ at: h, [a]: of(A.mapping, h), [b]: of(B.mapping, h) }));
  return { ok: true, ...c, unresolved_differs, agree: c.agree && !unresolved_differs.length, identical_files: textA === textB,
    review_status: "not_confirmed: the owner confirms that two people filled in these forms separately" };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  if (files.length !== 2) { console.error("usage: lookthrough-review.mjs <form-1.csv> <form-2.csv>"); process.exit(2); }
  const names = files.map((f) => path.basename(f, ".csv"));
  if (names[0] === names[1]) { console.error("the two forms need different file names"); process.exit(2); }
  const r = compareForms(readFileSync(files[0], "utf8"), readFileSync(files[1], "utf8"), names);
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}
