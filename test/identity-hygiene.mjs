// Identity hygiene check (#237): pattern-only, added lines only, values never printed.
// Every flagged value is generated here at runtime, so no file in this change
// contains one. Offline: the git cases run in a throwaway repository under the OS temp dir.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  scanLines, addedLines, report, validateAllowlist, loadAllowlist, isSyntheticAddress, MARKER,
} from "../scripts/identity-hygiene-check.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

// Runtime-generated values that are not synthetic by the policy's definition.
const rnd = (n) => crypto.randomBytes(n).toString("hex");
const addr = () => { let a; do a = "0x" + rnd(20); while (isSyntheticAddress(a)); return a; };
const label = () => "q" + rnd(4);
const emailAt = (domain) => `${label()}${"@"}${domain}`;
const realLookingEmail = emailAt(`${label()}.com`);
const realLookingAddr = addr();
const internalHost = `${label()}.${"corp"}`;
const L = (text, file = "docs/x.md", line = 1) => ({ file, line, text });

// ---- patterns ---------------------------------------------------------------------
check("a non-reserved email is flagged", scanLines([L(`contact ${realLookingEmail} today`)]).map((f) => f.kind).join() === "email");
check("an EVM address that is not synthetic is flagged", scanLines([L(`owner ${realLookingAddr}`)]).map((f) => f.kind).join() === "evm_address");
check("an internal hostname is flagged", scanLines([L(`ssh ${internalHost}`)]).map((f) => f.kind).join() === "internal_host");
for (const d of ["example.com", "example.org", "example.net", "ops.example", "svc.test", "x.invalid", "localhost"]) {
  check(`reserved domain ${d} is accepted`, scanLines([L(emailAt(d))]).length === 0);
}
check("repeated-byte addresses are accepted (0x00…, 0x11…, 0xab…)", scanLines([L("0x" + "00".repeat(20)), L("0x" + "11".repeat(20)), L("0x" + "ab".repeat(20))]).length === 0);
check("a 32-byte hash is not read as an address", scanLines([L("0x" + rnd(32))]).length === 0);
check("an address glued to more hex on either side is not read as an address", scanLines([L("deadbeef" + realLookingAddr.slice(2) + "00"), L("ff" + realLookingAddr), L(realLookingAddr + "ff")]).length === 0);
check(`a public contract address marked "${MARKER}" on its line is accepted`, scanLines([L(`router ${realLookingAddr} // ${MARKER}`)]).length === 0);
check("the marker does not excuse an email on the same line", scanLines([L(`${realLookingEmail} ${realLookingAddr} // ${MARKER}`)]).map((f) => f.kind).join() === "email");
check("binary, lockfile and node_modules paths are skipped",
  ["a.png", "package-lock.json", "node_modules/x/y.js", "assets/i.svg"].every((f) => scanLines([L(realLookingEmail, f)]).length === 0));
check("several findings on one line are each reported", scanLines([L(`${realLookingEmail} ${addr()} ${addr()}`)]).length === 3);

// ---- allowlist --------------------------------------------------------------------
const good = validateAllowlist({ entries: [{ value: realLookingAddr.toUpperCase().replace("0X", "0x"), kind: "evm_address", reason: "documented public contract for tests" }] });
check("an allowlisted value is accepted (case-insensitive)", scanLines([L(realLookingAddr)], good).length === 0);
for (const [name, bad] of [
  ["no entries", {}],
  ["entry without reason", { entries: [{ value: "a", kind: "email" }] }],
  ["entry with a short reason", { entries: [{ value: "a", kind: "email", reason: "ok" }] }],
  ["entry with an unknown kind", { entries: [{ value: "a", kind: "phone", reason: "documented synthetic value" }] }],
]) {
  let code = null; try { validateAllowlist(bad); } catch (e) { code = e.code; }
  check(`allowlist refused: ${name}`, code === "bad_allowlist", code);
}
const shipped = JSON.parse(fs.readFileSync(new URL("../scripts/identity-hygiene-allowlist.json", import.meta.url), "utf8"));
check("the shipped allowlist is valid and holds no entries (synthetic values need none)", loadAllowlist().size === 0 && shipped.entries.length === 0);

// ---- report never prints the value -----------------------------------------------------
const found = scanLines([L(`${realLookingEmail} ${realLookingAddr} ${internalHost}`, "test/fixtures/f.json", 7)]);
const rep = report(found);
check("the report names file, line and kind", rep.includes("test/fixtures/f.json:7  email") && rep.includes("evm_address") && rep.includes("internal_host"));
check("the report never contains a matched value", ![realLookingEmail, realLookingAddr, realLookingAddr.slice(2), internalHost].some((v) => rep.toLowerCase().includes(v.toLowerCase())));

// ---- diff parsing ----------------------------------------------------------------------
const diff = [
  "diff --git a/docs/a.md b/docs/a.md", "--- a/docs/a.md", "+++ b/docs/a.md",
  "@@ -3,0 +4,2 @@", `+first ${realLookingEmail}`, "+second",
  "@@ -9 +11 @@", "-old", `+third ${realLookingAddr}`,
  "diff --git a/gone.md b/gone.md", "--- a/gone.md", "+++ /dev/null", "@@ -1 +0,0 @@", `-${realLookingEmail}`,
].join("\n");
const added = addedLines(diff);
check("added lines carry their new line numbers; removed lines and deleted files are ignored",
  JSON.stringify(added.map((a) => [a.file, a.line])) === JSON.stringify([["docs/a.md", 4], ["docs/a.md", 5], ["docs/a.md", 11]]));
check("only added lines are scanned", JSON.stringify(scanLines(added).map((f) => [f.line, f.kind])) === JSON.stringify([[4, "email"], [11, "evm_address"]]));

// ---- CLI over a throwaway git repository ---------------------------------------------
const script = fileURLToPathSafe(new URL("../scripts/identity-hygiene-check.mjs", import.meta.url));
function fileURLToPathSafe(u) { return decodeURIComponent(u.pathname); }
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-"));
const git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
fs.mkdirSync(path.join(repo, "scripts"));
fs.copyFileSync(new URL("../scripts/identity-hygiene-allowlist.json", import.meta.url), path.join(repo, "scripts/identity-hygiene-allowlist.json"));
fs.copyFileSync(script, path.join(repo, "scripts/identity-hygiene-check.mjs"));
fs.writeFileSync(path.join(repo, "old.md"), `pre-existing ${realLookingEmail}\n`);
git("init", "-q", "-b", "base"); git("add", "-A"); git("commit", "-qm", "base");
const run = () => spawnSync(process.execPath, ["scripts/identity-hygiene-check.mjs", "--base", "base"], { cwd: repo, encoding: "utf8" });
git("checkout", "-q", "-b", "change");
fs.writeFileSync(path.join(repo, "clean.md"), `synthetic ${emailAt("example.com")} and ${"0x" + "22".repeat(20)}\n`);
git("add", "-A"); git("commit", "-qm", "clean");
let r = run();
check("CLI: a change with synthetic values only exits 0, and the pre-existing line is not reported", r.status === 0 && !r.stdout.includes("old.md"), r.stdout + r.stderr);
fs.writeFileSync(path.join(repo, "fixture.json"), JSON.stringify({ owner: realLookingAddr, contact: realLookingEmail }, null, 2) + "\n");
git("add", "-A"); git("commit", "-qm", "negative fixture");
r = run();
check("CLI: the negative fixture fails with exit 1", r.status === 1, r.status);
check("CLI: the failure lists fixture.json lines 2 and 3 and no value", /fixture\.json:2\s+evm_address/.test(r.stdout) && /fixture\.json:3\s+email/.test(r.stdout) &&
  ![realLookingEmail, realLookingAddr.slice(2)].some((v) => (r.stdout + r.stderr).toLowerCase().includes(v.toLowerCase())), r.stdout);
r = spawnSync(process.execPath, ["scripts/identity-hygiene-check.mjs", "--base", "no-such-ref"], { cwd: repo, encoding: "utf8" });
check("CLI: an unknown base exits 2 (never passes silently)", r.status === 2, r.status);
fs.writeFileSync(path.join(repo, "scripts/identity-hygiene-allowlist.json"), JSON.stringify({ entries: [{ value: realLookingAddr, kind: "evm_address" }] }));
r = run();
check("CLI: an allowlist entry without a reason exits 2", r.status === 2, r.status);
fs.rmSync(repo, { recursive: true, force: true });

// ---- this change passes its own check ------------------------------------------------
const own = ["docs/identity-hygiene.md", "scripts/identity-hygiene-check.mjs", "scripts/identity-hygiene-allowlist.json", "test/identity-hygiene.mjs"]
  .filter((f) => fs.existsSync(f))
  .flatMap((f) => fs.readFileSync(f, "utf8").split("\n").map((text, i) => ({ file: f, line: i + 1, text })));
check("the files of this change pass the check themselves", own.length > 100 && scanLines(own, loadAllowlist()).length === 0, scanLines(own, loadAllowlist()));

// ---- this checkout: the check runs from the test suite ---------------------------------
// (1) The owner and identity process files are scanned in full, always. A
//     finding names file, line and kind only.
export const GOVERNED = [
  "docs/CONTRIBUTING.md", "SECURITY.md", "threat_model.md",
  "docs/identity-hygiene.md", "docs/owner-lifecycle.md", "docs/step-up.md", "docs/architecture/verified-identity.md",
  "docs/process/pull-request-template.md", "docs/process/issue-template-config.yml",
  "test/fixtures/owner/proposed-owner-recovery.sql",
  "worker/lib/owner.js", "worker/lib/identity-link.js", "worker/lib/step-up.js",
  ...(fs.existsSync("docs/rehearsals") ? fs.readdirSync("docs/rehearsals").filter((f) => f.endsWith(".md")).map((f) => "docs/rehearsals/" + f) : []),
];
const governedMissing = GOVERNED.filter((f) => !fs.existsSync(f));
check("the governed process files exist", governedMissing.length === 0, governedMissing);
const governedLines = GOVERNED.filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, "utf8").split("\n").map((text, i) => ({ file: f, line: i + 1, text })));
const governedFindings = scanLines(governedLines, loadAllowlist());
check("the governed process files pass the check in full", governedFindings.length === 0, governedFindings);
{
  const contributing = fs.existsSync("docs/CONTRIBUTING.md") ? fs.readFileSync("docs/CONTRIBUTING.md", "utf8") : "";
  check("docs/CONTRIBUTING.md carries the hygiene rule, the private-triage route and the check command",
    contributing.includes("the designated owner") && contributing.includes("docs/identity-hygiene.md") && contributing.includes("SECURITY.md") &&
    contributing.includes("scripts/identity-hygiene-check.mjs") && contributing.includes("IDENTITY_HYGIENE_BASE"));
  const template = fs.readFileSync(".github/pull_request_template.md", "utf8");
  const copy = fs.readFileSync("docs/process/pull-request-template.md", "utf8");
  check("the pull request template GitHub shows is the reviewed copy, with the identity checklist",
    copy.replace(/^<!--[\s\S]*?-->\s*/, "") === template && template.includes("scripts/identity-hygiene-check.mjs"));
  const noComment = (f) => fs.readFileSync(f, "utf8").replace(/^#.*\n/gm, "");
  check("the issue-template config GitHub uses is the reviewed copy, with the private reporting link",
    noComment("docs/process/issue-template-config.yml") === noComment(".github/ISSUE_TEMPLATE/config.yml") && noComment(".github/ISSUE_TEMPLATE/config.yml").includes("/security/advisories/new"));
  const tpl = fs.existsSync("docs/process/pull-request-template.md") ? fs.readFileSync("docs/process/pull-request-template.md", "utf8") : "";
  check("the PR template draft carries the hygiene checklist", /designated owner/.test(tpl) && tpl.includes("scripts/identity-hygiene-check.mjs") && /private vulnerability reporting/.test(tpl));
}
// (2) Lines added since IDENTITY_HYGIENE_BASE.
//     Without it the diff scan is not run and the suite says so; it never
//     passes silently on a missing base.
{
  const base = process.env.IDENTITY_HYGIENE_BASE;
  if (base) {
    const r2 = spawnSync(process.execPath, ["scripts/identity-hygiene-check.mjs", "--base", base], { encoding: "utf8" });
    check(`lines added since ${base.slice(0, 12)} pass the check (exit 0)`, r2.status === 0, (r2.stdout + r2.stderr).split("\n").slice(0, 20).join("\n"));
  } else {
    console.log("NOTE  diff scan not run: IDENTITY_HYGIENE_BASE is unset (see docs/CONTRIBUTING.md)");
  }
}

// ---- no test fixture reuses a deployed identity value (S12 criterion 49) --------------
// A wallet address or e-mail written into the deployed configuration names a
// real principal. A fixture must use a throwaway key's address instead, so the
// suite never links that principal to anything. Only file names are reported.
{
  const IDENTITY = /\b0x[0-9a-fA-F]{40}\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const deployedValues = (text) => [...new Set((text.match(IDENTITY) || []).map((v) => v.toLowerCase()))]
    .filter((v) => !(v.startsWith("0x") && isSyntheticAddress(v)) && !/@(example\.(com|org|net)|[^@]*\.(test|invalid|example))$/.test(v));
  const reusing = (values, files) => files.filter(({ text }) => { const t = text.toLowerCase(); return values.some((v) => t.includes(v)); }).map((f) => f.file);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(m?js|cjs|json|sql)$/.test(e.name) ? [path.join(dir, e.name)] : []);

  const values = ["wrangler.jsonc", "cloudflare.toml"].filter((f) => fs.existsSync(f)).flatMap((f) => deployedValues(fs.readFileSync(f, "utf8")));
  const testFiles = walk("test").map((f) => ({ file: f, text: fs.readFileSync(f, "utf8") }));
  const hits = reusing(values, testFiles);
  check("no file under test/ contains a wallet address or e-mail from the deployed configuration (file names only)", hits.length === 0, hits);

  const deployed = addr();
  check("self-test: a fixture holding a deployed address is flagged, by file name only",
    JSON.stringify(reusing(deployedValues(`"ADMIN": "${deployed}"`), [{ file: "test/x.mjs", text: `const A = "${deployed.toUpperCase()}";` }])) === '["test/x.mjs"]');
  check("self-test: a throwaway-key address that is not deployed is not flagged",
    reusing(deployedValues(`"ADMIN": "${addr()}"`), [{ file: "test/x.mjs", text: `const A = "${addr()}";` }]).length === 0);
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nidentity-hygiene: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
