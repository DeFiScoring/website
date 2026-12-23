#!/usr/bin/env node
// Curriculum plans (INT-069, #1137).
//
//   node tools/intel/eval/curriculum-cli.mjs plan <input.json>
//       input: { registry, training, heldout, report, learner, history?, gaps?, seed?, ...options }
//       mastery is derived from `report` with masteryFrom(); prints { ok, plan } or { ok: false, code }
//   node tools/intel/eval/curriculum-cli.mjs --write-contract
//       regenerates tools/intel/contracts/curriculum.v1.json
//
// Offline; reads only the file named.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { plan, masteryFrom, describe, DEFAULTS } from "./curriculum.mjs";
import { parseUnambiguous } from "../lib/unambiguous-json.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const [cmd, file] = process.argv.slice(2);
if (cmd === "--write-contract") {
  fs.writeFileSync(path.join(root, "tools/intel/contracts/curriculum.v1.json"), JSON.stringify(describe(), null, 2) + "\n");
  process.exit(0);
}
if (cmd !== "plan" || !file) { process.stderr.write("usage: curriculum-cli.mjs plan <input.json> | --write-contract\n"); process.exit(2); }
let input;
try { input = parseUnambiguous(fs.readFileSync(file, "utf8")); } catch { process.stdout.write(JSON.stringify({ ok: false, code: "unreadable" }) + "\n"); process.exit(1); }
const { report, ...rest } = input ?? {};
const { mastery_target = DEFAULTS.mastery, min_n = DEFAULTS.min_n } = rest;
const m = masteryFrom(report, rest.learner, { mastery: mastery_target, min_n });
const out = m.ok ? plan({ ...rest, mastery: m.mastery }) : m;
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
process.exitCode = out.ok ? 0 : 1;
