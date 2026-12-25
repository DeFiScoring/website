#!/usr/bin/env node
// #713 prototype, prompts 12 to 26: keyboard focus after each action, links
// between boards, printed pages and exported files. These are the checks the
// data format of prototype-713-states.cjs cannot express.
//
// Each part in test/fixtures/prototype-713-focus/ is a script that takes the
// repository root, prints its checks and exits 1 when one fails. Three run at
// a time.
//
//   NODE_PATH=$(npm root -g) node test/prototype-713-focus.cjs [--root <dir>] [part ...]
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const args = process.argv.slice(2);
const at = args.indexOf("--root");
const root = at < 0 ? path.resolve(__dirname, "..") : path.resolve(args.splice(at, 2)[1]);
const DIR = path.join(__dirname, "fixtures", "prototype-713-focus");
const all = fs.readdirSync(DIR).filter((f) => f.endsWith(".cjs")).map((f) => f.slice(0, -4)).sort();
const unknown = args.filter((a) => !all.includes(a));
if (unknown.length) { console.error(`unknown part: ${unknown.join(", ")}. Parts: ${all.join(", ")}`); process.exit(2); }
const queue = args.length ? [...args] : [...all];
const total = queue.length;
let failed = 0;

const run = (part) => new Promise((done) => {
  const child = spawn(process.execPath, [path.join(DIR, part + ".cjs"), root], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  child.on("error", (e) => { out += e.message; });
  child.on("close", (code) => {
    if (code !== 0) failed++;
    console.log(`${code === 0 ? "PASS" : "FAIL"}  ${part}`);
    console.log(out.trimEnd().split("\n").map((l) => "    " + l).join("\n"));
    done();
  });
});
const lane = async () => { while (queue.length) await run(queue.shift()); };

Promise.all([lane(), lane(), lane()]).then(() => {
  console.log(`\n${total - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
