// Every Worker module is reachable from a deployed entry point, or listed in
// test/fixtures/wiring/unwired.json with a reason and an owning issue (#1733).
// Offline, and needs no git history.   node test/wiring-report.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { wiring, listProblems, entryPoints, perFolder, unassigned, LIST } from "../scripts/wiring-report.mjs";

// The number of entries without an owning issue may fall, never rise. Lower it
// when you assign some.
const MAX_UNASSIGNED = 138;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (typeof detail === "string" ? detail : JSON.stringify(detail))?.slice(0, 2000)}`); };

/* ---------- this repository ---------- */
const text = fs.readFileSync(path.join(ROOT, LIST), "utf8"), list = JSON.parse(text), report = await wiring(ROOT);
const problems = listProblems(list, report);
check("the list matches the modules nothing deployed imports", problems.length === 0, problems.join("\n      "));
check(`at most ${MAX_UNASSIGNED} entries have no owning issue`, unassigned(list) <= MAX_UNASSIGNED, unassigned(list));
check("one entry per line, so that two branches rarely conflict", text.split("\n").filter((l) => l.startsWith('  {"path":')).length === list.modules.length);
check("the entry points are the two Workers and the Pages router", ["functions-src/pages-router.js", "worker/analysis-workflow-entry.js", "worker/index.js"].every((e) => report.entries.includes(e)), report.entries);
check("modules that certainly run are reachable", ["worker/index.js", "worker/lib/auth.js", "worker/analysis-workflow-entry.js"].every((f) => report.modules.includes(f) && !report.unreachable.includes(f)));
const folders = perFolder(report), sum = (k) => folders.reduce((n, r) => n + r[k], 0);
check("the counts per folder add up", sum("modules") === report.modules.length && sum("unreachable") === report.unreachable.length, folders);
const cli = (...args) => spawnSync(process.execPath, ["--no-warnings", "scripts/wiring-report.mjs", ...args], { cwd: ROOT, encoding: "utf8" });
const shown = cli(), json = cli("--json");
check("the command prints the counts", shown.status === 0 && shown.stdout.includes(`${report.unreachable.length} of ${report.modules.length};`), shown);
check("the command prints JSON", json.status === 0 && JSON.stringify(JSON.parse(json.stdout).unreachable) === JSON.stringify(report.unreachable));
check("the command refuses an unknown option", cli("--fix").status === 2);

/* ---------- a small repository, broken in one way at a time ---------- */
const FILES = {
  "wrangler.jsonc": '{ // the main Worker\n "main": "worker/index.js", "env": { "preview": { "main": "./worker/preview.js" } } }',
  "wrangler.jobs.jsonc": '{ "main": "worker/jobs.js" }',
  "functions-src/pages-router.js": 'import { h } from "../worker/lib/headers.js"; export default h;',
  "worker/index.js": 'import { DurableObject } from "cloudflare:workers"; import "./lib/used.js"; export default DurableObject;',
  "worker/preview.js": 'export default 1;', "worker/jobs.js": 'import crypto from "node:crypto"; export default crypto;',
  "worker/lib/headers.js": 'export const h = 1;',
  "worker/lib/used.js": '// a comment may say import(name)\nexport const load = () => import("./lazy.js");',
  "worker/lib/lazy.js": 'export default 1;', "worker/lib/idle.js": 'export default 1;', "worker/lib/notes.txt": "not a module",
};
const ENTRY = { path: "worker/lib/idle.js", owner_issue: 12, reason: "Waits for a decision." };
const roots = [];
function repo(changes = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "wiring-")); roots.push(dir);
  for (const [name, body] of Object.entries({ ...FILES, ...changes })) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}
const judge = async (changes, modules = [ENTRY]) => listProblems({ modules }, await wiring(repo(changes)));
const only = (got, ...words) => got.length === 1 && words.every((w) => got[0].includes(w));
try {
  check("fixture: every settings file counts, its environments too", entryPoints(repo()).join() === "functions-src/pages-router.js,worker/index.js,worker/jobs.js,worker/preview.js");
  check("fixture: a true list has no problem", (await judge()).length === 0, await judge());
  const NEW = "worker/lib/new.js";
  for (const [name, changes, modules, ...words] of [
    ["a new module that nothing imports", { [NEW]: "export default 1;" }, undefined, NEW, "nothing deployed imports it"],
    ["a new .mjs module that nothing imports", { "worker/lib/new.mjs": "export default 1;" }, undefined, "worker/lib/new.mjs", "nothing deployed imports it"],
    ["a new module that only an unreachable one imports", { [NEW]: "export default 1;", "worker/lib/idle.js": 'import "./new.js";' }, undefined, NEW, "nothing deployed imports it"],
    ["an entry whose module is reachable now", { "worker/lib/lazy.js": 'import "./idle.js";' }, undefined, "worker/lib/idle.js", "reachable now"],
    ["an entry whose file is gone", {}, [{ ...ENTRY, path: "worker/lib/gone.js" }, ENTRY], "worker/lib/gone.js", "no longer exists"],
    ["an entry without a reason", {}, [{ path: ENTRY.path, owner_issue: 12, reason: " " }], "needs a reason"],
    ["an owner that is a name", {}, [{ ...ENTRY, owner_issue: "someone" }], "owner_issue"],
    ["an owner that is text, not a number", {}, [{ ...ENTRY, owner_issue: "#12" }], "owner_issue"],
    ["an entry with another field", {}, [{ ...ENTRY, note: "x" }], "exactly path"],
    ["an entry that is not an object", {}, [null, ENTRY], "needs a path"],
    ["an entry listed twice", {}, [ENTRY, ENTRY], "listed twice"],
    ["a list out of order", { "worker/lib/a.js": "export default 1;" }, [ENTRY, { ...ENTRY, path: "worker/lib/a.js" }], "out of order"],
    ["an entry point with a computed import", { "worker/jobs.js": "export default (name) => import(name);" }, undefined, "worker/jobs.js", "computed"],
    ["a computed import built from a template", { "worker/lib/lazy.js": "export default (n) => import(`./${n}/x.js`);" }, undefined, "worker/lib/lazy.js", "computed"],
    ["a computed import over two lines", { "worker/lib/lazy.js": "export default (n) => import(\n  /* 'which' */ n\n);" }, undefined, "worker/lib/lazy.js", "computed"],
  ]) { const got = await judge(changes, modules); check(`refused: ${name}`, only(got, ...words), got); }
  check("refused: a list without entries", listProblems({}, await wiring(repo())).length === 1);
  check("an unassigned entry is allowed, and counted", (await judge({}, [{ ...ENTRY, owner_issue: "unassigned" }])).length === 0 && unassigned({ modules: [ENTRY, { ...ENTRY, owner_issue: "unassigned" }] }) === 1);
  check("a missing import stops the report", await wiring(repo({ "worker/jobs.js": 'import "./missing.js";' })).then(() => false, () => true));
} finally { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }); }

console.log(`\n${report.unreachable.length} of ${report.modules.length} modules not reachable, ${unassigned(list)} without an owning issue. ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
