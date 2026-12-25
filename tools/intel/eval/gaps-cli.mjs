#!/usr/bin/env node
// Research-gap discovery (INT-068, #1136).
//
//   node tools/intel/eval/gaps-cli.mjs discover <input.json>
//       input: { registry, reports, knowledge, now, target?, min_n?, max_age_days? }
//       (no source resolver from the command line: source staleness is not claimed)
//       prints { ok, result } or { ok: false, code }; exit 0 when gaps were derived
//   node tools/intel/eval/gaps-cli.mjs --write-contract
//       regenerates tools/intel/contracts/research-gaps.v1.json
//
// Offline; reads only the file named.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discover, describe } from "./gaps.mjs";
import { parseUnambiguous } from "../lib/unambiguous-json.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const [cmd, file] = process.argv.slice(2);
if (cmd === "--write-contract") {
  fs.writeFileSync(path.join(root, "tools/intel/contracts/research-gaps.v1.json"), JSON.stringify(describe(), null, 2) + "\n");
  process.exit(0);
}
if (cmd !== "discover" || !file) { process.stderr.write("usage: gaps-cli.mjs discover <input.json> | --write-contract\n"); process.exit(2); }
let input;
try { input = parseUnambiguous(fs.readFileSync(file, "utf8")); } catch { process.stdout.write(JSON.stringify({ ok: false, code: "unreadable" }) + "\n"); process.exit(1); }
const { resolveSource, ...rest } = input ?? {};
const out = discover({ ...rest, resolveSource: null });
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
process.exitCode = out.ok ? 0 : 1;
