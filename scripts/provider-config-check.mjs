#!/usr/bin/env node
/* Can the live Worker read a whole wallet with the providers it has? (#119, #1691)
 *
 *   npx wrangler secret list --format json | node scripts/provider-config-check.mjs
 *   curl -s 'https://defiscoring.com/api/portfolio/_diag?address=<public address>' | node scripts/provider-config-check.mjs
 *
 * Read-only and offline: it reads names from stdin, and the names under `vars` in wrangler.jsonc. Neither
 * command shows a value, and this script never prints anything it was given except names from its own list.
 * It cannot tell whether a key works, only whether one is set. SECRETS.md, "What a complete wallet scan
 * needs", has the reasons.
 *
 * Exit code: 0 a score with all its inputs can be stored, 1 it cannot, 2 the input was not usable or does not decide it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const NODES = ["RPC_URL_10", "RPC_URL_42161", "RPC_URL_8453", "RPC_URL_137"];
const ETHEREUM_NODES = ["ETH_RPC_URL", "RPC_URL_1"];
export const NAMES = ["ETHERSCAN_API_KEY", "ALCHEMY_KEY", "MORALIS_KEY", ...NODES, ...ETHEREUM_NODES];

// Which of NAMES are set (true), not set (false) or not told by this source (absent).
export function presence(input, vars = []) {
  const out = {};
  if (Array.isArray(input) && input.every((s) => s && typeof s.name === "string")) {
    for (const n of NAMES) out[n] = input.some((s) => s.name === n) || vars.includes(n);
  } else if (input && typeof input.keys_present === "object" && input.keys_present) {
    for (const n of NAMES) {
      if (typeof input.keys_present[n] === "boolean") out[n] = input.keys_present[n];
      else if (vars.includes(n)) out[n] = true;
    }
  } else return null;
  return out;
}

const every = (list) => (list.includes(false) ? false : list.includes(undefined) ? undefined : true);
const some = (list) => (list.includes(true) ? true : list.includes(undefined) ? undefined : false);

// What a scan can read: true, false, or undefined when this source does not say.
export function scanCoverage(p) {
  const nodes = every([...NODES.map((n) => p[n]), some(ETHEREUM_NODES.map((n) => p[n]))]);
  const balances = some([p.ALCHEMY_KEY, p.MORALIS_KEY]);
  const lending = some([p.ALCHEMY_KEY, nodes]);
  const age = p.ETHERSCAN_API_KEY;
  return { balances, lending, age, ageOnOptimismAndBase: every([age, p.ALCHEMY_KEY]), 
    // Without the explorer key a score is still stored, but with a neutral age that nobody read. That is not a whole one.
    stored: every([balances, lending, age]) };
}

// The names under "vars" in wrangler.jsonc. Values are not looked at.
export function varNames(text) {
  const block = /"vars"\s*:\s*\{([\s\S]*?)\n\s{2}\}/.exec(text);
  return block ? [...block[1].matchAll(/^\s*"([A-Z][A-Z0-9_]*)"\s*:/gm)].map((m) => m[1]) : [];
}

const say = (v) => (v === undefined ? "not known from this input" : v ? "yes" : "no");

export function report(input, vars) {
  const p = presence(input, vars);
  if (!p) return { code: 2, text: "The input is neither a list of secret names nor the answer of /api/portfolio/_diag. Nothing of it is shown here." };
  const c = scanCoverage(p);
  return {
    code: c.stored === undefined ? 2 : c.stored ? 0 : 1,
    text: [
      ...NAMES.map((n) => `${n.padEnd(18)} ${p[n] === undefined ? "not known from this input" : p[n] ? "set" : "NOT SET"}`), "",
      `Balances on every chain      ${say(c.balances)}`,
      `Lending on every chain       ${say(c.lending)}`,
      `Account age                  ${say(c.age)}${c.age && !c.ageOnOptimismAndBase ? " (a free explorer key leaves out Optimism and Base)" : ""}`,
      `A whole score can be stored  ${say(c.stored)}`,
    ].join("\n"),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let input = null;
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { /* reported below, without the text */ }
  const r = report(input, varNames(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")));
  console.log(r.text);
  process.exitCode = r.code;
}
