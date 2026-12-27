// Publisher inventory (#583, #548, #133, #126): docs/publishers.json lists every
// path that can publish or change what production serves. This suite checks the
// inventory's schema and cross-checks it against the repository, so a new
// publishing workflow step, npm script or repository script that is not listed
// fails here. A `--dry-run` invocation is not a publication and is ignored.
//
// Offline: reads files only. Run standalone:
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/publishers.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import { legacyPages } from "../scripts/release-evidence.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// ---- publication detectors (exported shape kept local; fixtures below) ----

// A shell command that publishes: wrangler deploy / versions upload|deploy /
// pages deploy / rollback / secret put. The binary may be quoted
// ("$GITHUB_WORKSPACE/node_modules/.bin/wrangler" pages deploy …).
const PUBLISH_CMD = /wrangler["']?\s+(deploy\b|versions\s+(upload|deploy)\b|pages\s+deploy\b|rollback\b|secret\s+put\b)/;
// Third-party actions that publish.
const PUBLISH_ACTION = /^(actions\/deploy-pages|actions\/upload-pages-artifact|cloudflare\/(wrangler-action|pages-action)|peaceiris\/actions-gh-pages|JamesIves\/github-pages-deploy-action)@/;

/** Logical shell commands of a `run:` block: comments dropped, `\` continuations joined. */
export function logicalCommands(run) {
  const out = [];
  let cur = "";
  for (const raw of String(run).split("\n")) {
    const line = raw.replace(/^\s*#.*$/, "");
    if (/\\\s*$/.test(line)) { cur += line.replace(/\\\s*$/, " "); continue; }
    cur += line;
    if (cur.trim()) out.push(cur.trim());
    cur = "";
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** True when a command publishes (and is not a --dry-run). */
export function publishes(cmd) {
  return PUBLISH_CMD.test(cmd) && !/--dry-run(?!=false)/.test(cmd);
}

/** [{ workflow, job, how }] for every publishing step in a parsed workflow. */
export function publishingSteps(file, doc) {
  const hits = [];
  for (const [job, def] of Object.entries(doc?.jobs || {})) {
    for (const step of def?.steps || []) {
      if (typeof step?.uses === "string" && PUBLISH_ACTION.test(step.uses)) hits.push({ workflow: file, job, how: step.uses });
      if (typeof step?.run === "string") {
        for (const c of logicalCommands(step.run)) if (publishes(c)) hits.push({ workflow: file, job, how: c.slice(0, 80) });
      }
    }
  }
  return hits;
}

/** Repository scripts that publish: shell lines, or spawn argument arrays in .mjs/.js. */
export function scriptPublishes(file, text) {
  if (/\.sh$/.test(file)) return logicalCommands(text).some(publishes);
  // A whole command line handed to a shell call, e.g. execSync("npx wrangler deploy").
  // Only the first argument of exec*/spawn* calls counts: messages that merely
  // name a command are not executions.
  const calls = [...text.matchAll(/\b(?:execSync|execFileSync|exec|spawnSync|spawn|execa)\s*\(\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`]*`)/g)].map((m) => m[1].slice(1, -1));
  if (calls.some((l) => logicalCommands(l).some(publishes))) return true;
  const arrays = text.match(/\[\s*"(deploy|rollback|versions|pages|secret)"[^\]]*\]/g) || [];
  return arrays.some((a) => {
    const words = (a.match(/"([^"]*)"/g) || []).map((w) => w.slice(1, -1));
    if (words.includes("--dry-run")) return false;
    const [a0, a1] = words;
    return a0 === "deploy" || a0 === "rollback" || (a0 === "versions" && (a1 === "upload" || a1 === "deploy"))
      || (a0 === "pages" && a1 === "deploy") || (a0 === "secret" && a1 === "put");
  });
}

// ---- detector fixtures ----
check("detector: a .mjs that runs execSync(\"npx wrangler deploy\") publishes", scriptPublishes("scripts/zz.mjs", 'import { execSync } from "node:child_process";\nexecSync("npx wrangler deploy");'));
check("detector: a message naming `wrangler deploy` is not an execution", !scriptPublishes("scripts/zz.mjs", 'console.error("the wrangler deploy step failed");'));
check("detector: execSync of a --dry-run deploy does not publish", !scriptPublishes("scripts/zz.mjs", 'execSync("npx wrangler deploy --dry-run");'));
check("detector: `npx --no-install wrangler deploy --config …` publishes", publishes("npx --no-install wrangler deploy --config wrangler.release.jsonc --var X:1"));
check("detector: quoted binary `\"…/wrangler\" pages deploy site` publishes", publishes(`"$GITHUB_WORKSPACE/node_modules/.bin/wrangler" pages deploy site --project-name p`));
check("detector: `wrangler versions upload` publishes (a version, even if not activated)", publishes("npx wrangler versions upload"));
check("detector: `wrangler deploy --dry-run` does not publish", !publishes("npx wrangler deploy --dry-run --outdir dist"));
check("detector: `--dry-run=false` still publishes", publishes("npx wrangler deploy --dry-run=false"));
check("detector: `wrangler dev` and `wrangler d1 migrations apply` are not publications",
  !publishes("wrangler dev") && !publishes("wrangler d1 migrations apply defi_health --remote"));
check("detector: comments are not commands; continuations are joined",
  logicalCommands("# wrangler deploy here\nnpx wrangler \\\n  deploy --config x").length === 1
  && publishes(logicalCommands("# wrangler deploy here\nnpx wrangler \\\n  deploy --config x")[0])
  && logicalCommands("# wrangler deploy").length === 0);
{
  const doc = yaml.load(`
jobs:
  a: { steps: [ { run: "npx wrangler deploy --dry-run" }, { uses: "actions/upload-artifact@x" } ] }
  b: { steps: [ { run: "echo hi\\nnpx wrangler deploy" } ] }
  c: { steps: [ { uses: "actions/deploy-pages@abc" } ] }
`);
  const hits = publishingSteps("x.yml", doc).map((h) => h.job).sort().join(",");
  check("detector: a workflow fixture yields exactly the publishing jobs (b, c), not the dry-run or artifact upload", hits === "b,c", hits);
}
check("detector: spawn arrays — [\"deploy\",\"--dry-run\"] no, [\"deploy\"] yes, [\"secret\",\"put\",…] yes",
  !scriptPublishes("a.mjs", 'spawn(w, ["deploy", "--dry-run", "--outdir", o])')
  && scriptPublishes("a.mjs", 'spawn(w, ["deploy", "--config", c])')
  && scriptPublishes("a.mjs", 'run(["secret", "put", name])'));

// ---- schema ----
let inv = null;
try { inv = JSON.parse(read("docs/publishers.json")); } catch (e) { check("docs/publishers.json parses", false, e.message); }
const KINDS = ["workflow", "external", "npm-script", "manual"];
const STATUSES = ["active", "available", "disabled", "retired"];
const ROLES = Object.keys(inv?.roles || {});
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const rows = Array.isArray(inv?.publishers) ? inv.publishers : [];
const today = new Date().toISOString().slice(0, 10);

check("inventory: dated (as_of YYYY-MM-DD, not in the future)", DATE.test(inv?.as_of || "") && inv.as_of <= today, inv?.as_of);
check("inventory: roles cover primary, candidate, second-publisher, legacy, fallback, config, disabled",
  ["primary", "candidate", "second-publisher", "legacy", "fallback", "config", "disabled"].every((r) => ROLES.includes(r)), ROLES);
check("inventory: has rows", rows.length >= 4, rows.length);
check("inventory: ids are unique", new Set(rows.map((r) => r.id)).size === rows.length);

const REQUIRED = ["id", "kind", "trigger", "publishes", "serves", "identity", "role", "role_decision", "state", "retirement_gate", "rollback_owner", "owner_action", "issues"];
for (const r of rows) {
  const p = `row ${r.id}`;
  const missing = REQUIRED.filter((k) => r[k] === undefined || r[k] === null || (typeof r[k] === "string" && !r[k].trim()));
  check(`${p}: every field present and non-empty`, missing.length === 0, missing);
  check(`${p}: kind is one of ${KINDS.join("/")}`, KINDS.includes(r.kind), r.kind);
  check(`${p}: role is a declared role`, ROLES.includes(r.role), r.role);
  check(`${p}: serves is a list of hostnames`, Array.isArray(r.serves) && r.serves.every((h) => typeof h === "string" && h));
  check(`${p}: issues are issue numbers`, Array.isArray(r.issues) && r.issues.length > 0 && r.issues.every((n) => Number.isInteger(n) && n > 0), r.issues);
  const s = r.state || {};
  check(`${p}: state has a status and an as_of date no later than the inventory`,
    STATUSES.includes(s.status) && DATE.test(s.as_of || "") && s.as_of <= inv.as_of, s);
  const ev = Array.isArray(s.evidence) ? s.evidence : [];
  check(`${p}: state carries dated evidence (date, source, statement)`,
    ev.length > 0 && ev.every((e) => DATE.test(e?.date || "") && e.date <= inv.as_of && e.source?.trim() && e.statement?.trim()), ev);
  if (/undecided/i.test(r.role_decision)) check(`${p}: an undecided role names its issue`, r.issues.length > 0 && /#\d+/.test(r.role_decision), r.role_decision);
  if (r.role === "second-publisher" && s.status === "active") {
    check(`${p}: an active second publisher has an owner action and a dated retirement gate`, !/^none$/i.test(r.owner_action) && /#\d+/.test(r.retirement_gate), r);
  }
  if (r.kind === "workflow") {
    const exists = fs.existsSync(path.join(root, r.workflow || "-"));
    check(`${p}: names an existing workflow file`, exists, r.workflow);
    if (exists) {
      const doc = yaml.load(read(r.workflow));
      const jobs = Array.isArray(r.jobs) ? r.jobs : [];
      check(`${p}: names jobs that exist in ${r.workflow}`, jobs.length > 0 && jobs.every((j) => doc?.jobs?.[j]), jobs);
      const pubJobs = new Set(publishingSteps(r.workflow, doc).map((h) => h.job));
      check(`${p}: each named job actually publishes (no stale row)`, jobs.every((j) => pubJobs.has(j)), { jobs, pubJobs: [...pubJobs] });
    }
  }
  if (r.kind === "external") check(`${p}: external publisher names its app slug or built-in workflow`, !!(r.app || r.workflow), r);
  if (Array.isArray(r.files)) check(`${p}: listed files exist`, r.files.every((f) => fs.existsSync(path.join(root, f))), r.files);
}
check("inventory: exactly one primary publisher (#548: one production publisher)", rows.filter((r) => r.role === "primary").length === 1);
const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
check("inventory: Workers Builds is listed (app cloudflare-workers-and-pages)",
  rows.some((r) => r.kind === "external" && r.app === "cloudflare-workers-and-pages"));
check("inventory: legacy GitHub Pages is listed (dynamic/pages/pages-build-deployment)",
  rows.some((r) => r.kind === "external" && r.workflow === "dynamic/pages/pages-build-deployment"));

// ---- cross-check: every publishing workflow job is listed ----
const wfDir = path.join(root, ".github/workflows");
const listed = new Set(rows.filter((r) => r.kind === "workflow").flatMap((r) => (r.jobs || []).map((j) => `${r.workflow}#${j}`)));
const found = [];
for (const f of fs.readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
  const rel = `.github/workflows/${f}`;
  found.push(...publishingSteps(rel, yaml.load(read(rel))));
}
const unlisted = found.filter((h) => !listed.has(`${h.workflow}#${h.job}`));
check("workflows: every job that deploys or uploads (ignoring --dry-run) has an inventory row", unlisted.length === 0, unlisted);
check("workflows: the detector sees deploy.yml upload and pages.yml preview/rc/production",
  ["deploy.yml#upload", "pages.yml#preview", "pages.yml#rc", "pages.yml#production"].every((k) => found.some((h) => `${path.basename(h.workflow)}#${h.job}` === k)),
  found.map((h) => `${h.workflow}#${h.job}`));
check("workflows: tests.yml's `wrangler deploy --dry-run` is not counted as a publication",
  !found.some((h) => h.workflow.endsWith("tests.yml")));

// ---- cross-check: npm scripts ----
const pkg = JSON.parse(read("package.json"));
const pubScripts = Object.entries(pkg.scripts || {}).filter(([, cmd]) => publishes(cmd));
check("package.json: no npm script runs `wrangler deploy` (or another publish) without --dry-run (#548)", pubScripts.length === 0, pubScripts);
check("package.json: no npm script mentions a bare `wrangler deploy`",
  Object.values(pkg.scripts || {}).every((cmd) => !/\bwrangler\s+deploy\b(?!.*--dry-run)/.test(cmd)));
const npmRow = rows.find((r) => r.kind === "npm-script" && r.script === "deploy");
check("inventory: the neutralised `deploy` npm script keeps its row, role disabled", npmRow?.role === "disabled" && npmRow?.state?.status === "disabled", npmRow);
if (typeof pkg.scripts?.deploy === "string") {
  // Checked statically, never executed: a script that reaches Wrangler, or
  // runs another file, could publish for real. The accepted form is a single
  // `node -e "..."` that prints the deploy.yml path and exits 1.
  const d = pkg.scripts.deploy;
  const single = /^node -e "[^"]*"$/.test(d) || /^node -e '[^']*'$/.test(d);
  check("package.json: `npm run deploy` is one inline `node -e` with no other command (not executed)", single && !/\bwrangler\b|\bnpx\b|child_process|spawn|exec/.test(d), d);
  check("package.json: `npm run deploy` exits 1 and names .github/workflows/deploy.yml",
    /process\.exit\(1\)/.test(d) && /\.github\/workflows\/deploy\.yml/.test(d), d);
} else {
  check("package.json: `deploy` script removed (also acceptable)", true);
}

// ---- cross-check: repository scripts ----
const scriptFiles = fs.readdirSync(path.join(root, "scripts")).filter((f) => /\.(sh|mjs|js)$/.test(f)).map((f) => `scripts/${f}`);
const listedFiles = new Set(rows.flatMap((r) => r.files || []));
const pubFiles = scriptFiles.filter((f) => scriptPublishes(f, read(f)));
check("scripts: every repository script that publishes or changes the Worker has an inventory row",
  pubFiles.every((f) => listedFiles.has(f)), { pubFiles, listed: [...listedFiles] });
check("scripts: scripts/setup-worker-secrets.sh (`wrangler secret put`) is detected and listed",
  pubFiles.includes("scripts/setup-worker-secrets.sh") && listedFiles.has("scripts/setup-worker-secrets.sh"), pubFiles);
{
  // Without these no wallet score is stored (SECRETS.md), so the script must ask for them, and not as optional.
  const group = (name) => (read("scripts/setup-worker-secrets.sh").match(new RegExp(`^${name}=\\(\\n([\\s\\S]*?)^\\)`, "m"))?.[1].match(/^\s+[A-Z][A-Z0-9_]+/gm) || []).map((s) => s.trim()).join();
  check("scripts: setup-worker-secrets.sh asks for the keys of a complete wallet scan, one set or the other",
    group("SCAN_SECRETS") === "ALCHEMY_KEY" && group("SCAN_SECRETS_WITHOUT_ALCHEMY") === "MORALIS_KEY,RPC_URL_10,RPC_URL_42161,RPC_URL_8453,RPC_URL_137"
      && !/ALCHEMY|MORALIS/.test(group("OPTIONAL_SECRETS")), [group("SCAN_SECRETS"), group("SCAN_SECRETS_WITHOUT_ALCHEMY"), group("OPTIONAL_SECRETS")]);
}

// ---- gates agree with the evidence code ----
// Behavioural: with the default options, a last build (d - 1 h) ago is not
// quiet and (d + 1 h) ago is, where d = the inventory's quiet days.
{
  const d = inv?.windows?.legacy_quiet_days;
  const now = "2026-12-14T12:00:00Z";
  const ago = (h) => new Date(Date.parse(now) - h * 3600e3).toISOString();
  const at = (h) => legacyPages([{ created_at: ago(h), conclusion: "success" }], { now, mainPushes: [ago(1)] });
  const before = at(d * 24 - 1), after = at(d * 24 + 1);
  check("legacy gate: the inventory's quiet days equal legacyPages()'s default window in scripts/release-evidence.mjs",
    Number.isInteger(d) && before.quiet === false && after.quiet === true && after.retirement_evidence === "met",
    { d, before: before.quiet, after: after.quiet, evidence: after.retirement_evidence });
}
const gh = byId["github-pages-legacy"];
check("legacy gate: the GitHub Pages row states both windows (14 quiet days, 7 days with no GitHub Pages answer)",
  new RegExp(`\\b${inv?.windows?.legacy_quiet_days} quiet days\\b`).test(gh?.retirement_gate || "")
  && new RegExp(`\\b${inv?.windows?.legacy_answer_free_days} days with no\\b`).test(gh?.retirement_gate || ""), gh?.retirement_gate);
check("legacy gate: GitHub Pages role stays undecided until the owner records it on #583, and then names it",
  gh && (/undecided/.test(gh.role_decision) ? gh.issues.includes(583) : /unused|fallback/.test(gh.role_decision)), gh?.role_decision);
const wb = byId["workers-builds"];
check("#548 gate: the Workers Builds row states 5 clean main commits and 24 h of match",
  new RegExp(`next ${inv?.windows?.clean_main_commits} main commits`).test(wb?.retirement_gate || "")
  && new RegExp(`${inv?.windows?.match_hours} h of attestation`).test(wb?.retirement_gate || ""), wb?.retirement_gate);

// ---- documents point to the inventory, and carry no personal hostname or account id ----
const DOCS = ["docs/DEPLOYMENT.md", "docs/release-publisher.md", "docs/pages-migration.md", "docs/release-evidence-record-2026-12-14.md",
  "docs/release-evidence-record-2026-12-16.md"];
for (const d of DOCS) {
  const exists = fs.existsSync(path.join(root, d));
  check(`${d}: exists and links docs/publishers.json`, exists && /publishers\.json/.test(read(d)), d);
}
const PERSONAL_WORKERS_DEV = /\b[a-z0-9-]+\.(?!<)[a-z0-9-]+\.workers\.dev\b/i;
for (const d of [...DOCS, "docs/publishers.json"]) {
  if (!fs.existsSync(path.join(root, d))) continue;
  const t = read(d);
  check(`${d}: no account-specific workers.dev hostname (use defiscoring.<account>.workers.dev)`, !PERSONAL_WORKERS_DEV.test(t), (t.match(PERSONAL_WORKERS_DEV) || [])[0]?.replace(/\..*/, ".…"));
  check(`${d}: no 32-hex account identifier`, !/\b[0-9a-f]{32}\b/.test(t));
}

// ---- #126 criterion 4: the dated record names every credential, variable and binding ----
{
  const recPath = "docs/release-evidence-record-2026-12-14.md";
  const rec = fs.existsSync(path.join(root, recPath)) ? read(recPath) : "";
  const names = new Set();
  // intel-infrastructure.yml belongs to the isolated intel system (#1073):
  // its names are inventoried in tools/intel/infra/deploy.v1.json
  // (test/intel-infra.mjs), not in this dated production record. Only that
  // one file is skipped, so a new intel-*.yml is still inventoried here.
  for (const f of fs.readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f) && f !== "intel-infrastructure.yml")) {
    for (const m of read(`.github/workflows/${f}`).matchAll(/\b(?:secrets|vars)\.([A-Z][A-Z0-9_]*)/g)) if (m[1] !== "GITHUB_TOKEN") names.add(m[1]);
  }
  for (const m of read("wrangler.jsonc").matchAll(/"binding"\s*:\s*"([A-Z][A-Z0-9_]*)"/g)) names.add(m[1]);
  const absent = [...names].filter((n) => !rec.includes("`" + n + "`"));
  check("#126 record: every secrets.*/vars.* name in the workflows and every wrangler.jsonc binding is in the prerequisites inventory",
    names.size >= 8 && absent.length === 0, { absent, names: [...names] });
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
