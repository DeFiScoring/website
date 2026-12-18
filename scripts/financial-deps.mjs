// Flag dependency and runtime changes that can alter financial
// calculations, so they get a golden-fixture review (#84, #83).
//
//   node scripts/financial-deps.mjs --base origin/main [--head HEAD] [--json]
//
// Report-only: prints what needs review and why, always exits 0 unless it
// cannot read the commits (exit 2). Read-only: `git show` on two commits.
//
// What counts as "touching financial calculations" (or, kind "integrity",
// the hashes and signatures the Worker stores or decides on, INTEGRITY):
//   - a package in the import closure of the financial modules (FINANCIAL),
//     whose locked version changed, or which newly entered the closure;
//   - the runtime those modules execute on: .node-version (tests), and
//     wrangler.jsonc compatibility_date / compatibility_flags plus the locked
//     wrangler and esbuild (production bundle and workerd behaviour: BigInt,
//     Intl, Number formatting).
// Edits to the financial modules themselves are code changes reviewed with
// their own tests, not dependency updates, and are listed only for context.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Roots on main, then roots that open PRs add. A root absent at a commit is
// skipped, so listing it early is harmless; once it lands, the packages it
// imports are compared like any other. Planned: asset-bands #331, fx #265,
// score-inputs #392/#393, supply-netting and cohort-transforms #401. Move a
// name up when its module reaches main.
const lib = (n) => `worker/lib/${n}.js`;
export const FINANCIAL_PLANNED = ["asset-bands", "fx", "score-inputs", "supply-netting", "cohort-transforms"].map(lib);
export const FINANCIAL = ["cap-math", "univ3-math", "score", "morpho", "prices", "quantity", "rank-snapshot", "bands", "defi", "freshness", "protocol-score"]
  .map(lib).concat(FINANCIAL_PLANNED);
export const RUNTIME_PACKAGES = ["wrangler", "esbuild"];
// Modules whose output is a stored hash or a signature decision: sign-in
// (SIWE, session tokens, email links), the billing webhook signature, report
// content hashes, the model registry, audit chains and ids (#578). A package
// they import (today @noble/hashes and @noble/curves) is flagged like a
// financial one, as kind "integrity": its update needs the known-answer
// suite (test/crypto-known-answers.mjs) reviewed, not only the score fixtures.
export const INTEGRITY = ["auth", "stripe", "report-record", "model-registry", "audit", "ids", "reviewer-store", "incidents", "review-queue"]
  .map(lib).concat(["worker/handlers/auth-email.js"]);

const IMPORT = /^\s*(?:import|export)[^"';]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gm;

// Import closure from the roots, through relative imports. `read(file)`
// returns the source or null when the file does not exist at that commit.
export function closure(read, roots = FINANCIAL) {
  const files = new Set(), packages = new Set();
  const walk = (f) => {
    if (files.has(f)) return;
    const src = read(f);
    if (src == null) return;
    files.add(f);
    for (const m of src.matchAll(IMPORT)) {
      const spec = m[1] || m[2];
      if (spec.startsWith(".")) walk(path.posix.normalize(path.posix.join(path.posix.dirname(f), spec)));
      else if (!spec.startsWith("node:")) packages.add(spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);
    }
  };
  roots.forEach(walk);
  return { files: [...files].sort(), packages: [...packages].sort() };
}

export function lockedVersions(lockJson) {
  const out = {};
  try {
    for (const [k, v] of Object.entries(JSON.parse(lockJson || "{}").packages ?? {})) {
      const m = k.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/);
      if (m && k.split("node_modules/").length === 2) out[m[1]] = v.version;
    }
  } catch { /* unreadable lockfile: no versions */ }
  return out;
}

const stripJsonc = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/[^\n]*/g, "$1").replace(/,(\s*[}\]])/g, "$1");
export function runtimeOf({ wranglerJsonc, nodeVersion }) {
  let cfg = {};
  try { cfg = JSON.parse(stripJsonc(wranglerJsonc || "{}")); } catch { /* reported as unknown */ }
  return {
    node: (nodeVersion || "").trim() || null,
    compatibility_date: cfg.compatibility_date ?? null,
    compatibility_flags: [...(cfg.compatibility_flags ?? [])].sort(),
  };
}

// Compare two snapshots ({ read(file), lock, wranglerJsonc, nodeVersion }).
export function reviewFlags(base, head) {
  const cb = closure(base.read), ch = closure(head.read);
  const vb = lockedVersions(base.lock), vh = lockedVersions(head.lock);
  const rb = runtimeOf(base), rh = runtimeOf(head);
  const flags = [];
  for (const p of ch.packages) {
    if (!cb.packages.includes(p)) flags.push({ kind: "package-entered", subject: p, reason: `${p} is now imported by the financial modules (${vh[p] ?? "unlocked"})` });
    else if (vb[p] !== vh[p]) flags.push({ kind: "package-version", subject: p, reason: `${p} ${vb[p] ?? "?"} → ${vh[p] ?? "?"} is in the financial import closure` });
  }
  for (const p of RUNTIME_PACKAGES) {
    if (vb[p] !== vh[p]) flags.push({ kind: "runtime", subject: p, reason: `${p} ${vb[p] ?? "absent"} → ${vh[p] ?? "absent"} builds the bundle the financial modules run in` });
  }
  if (rb.node !== rh.node) flags.push({ kind: "runtime", subject: ".node-version", reason: `Node ${rb.node ?? "?"} → ${rh.node ?? "?"} runs the fixtures` });
  if (rb.compatibility_date !== rh.compatibility_date) flags.push({ kind: "runtime", subject: "compatibility_date", reason: `workerd ${rb.compatibility_date} → ${rh.compatibility_date}` });
  if (rb.compatibility_flags.join() !== rh.compatibility_flags.join()) {
    flags.push({ kind: "runtime", subject: "compatibility_flags", reason: `[${rb.compatibility_flags.join(", ")}] → [${rh.compatibility_flags.join(", ")}]` });
  }
  const ib = closure(base.read, INTEGRITY), ih = closure(head.read, INTEGRITY);
  for (const p of ih.packages) {
    if (flags.some((f) => f.subject === p)) continue;
    if (!ib.packages.includes(p)) flags.push({ kind: "integrity", subject: p, reason: `${p} is now imported by the sign-in, signature or stored-hash modules (${vh[p] ?? "unlocked"})` });
    else if (vb[p] !== vh[p]) flags.push({ kind: "integrity", subject: p, reason: `${p} ${vb[p] ?? "?"} → ${vh[p] ?? "?"} is imported by the sign-in, signature or stored-hash modules: review test/crypto-known-answers.mjs` });
  }
  const changedFinancial = ch.files.filter((f) => base.read(f) !== head.read(f));
  return { review_required: flags.length > 0, flags, closure: ch, integrity_closure: ih, changed_financial_modules: changedFinancial };
}

export function gitSnapshot(ref, cwd = process.cwd()) {
  const show = (f) => {
    try { return execFileSync("git", ["show", `${ref}:${f}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 }); } catch { return null; }
  };
  execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd, stdio: "ignore" });
  const cache = new Map();
  const read = (f) => (cache.has(f) ? cache.get(f) : (cache.set(f, show(f)), cache.get(f)));
  return { read, lock: show("package-lock.json"), wranglerJsonc: show("wrangler.jsonc"), nodeVersion: show(".node-version") };
}

export function summaryMarkdown(r) {
  if (!r.review_required) return "Financial dependencies: no change that needs a golden-fixture review.";
  return ["### Golden-fixture review required (#84)", "",
    ...r.flags.map((f) => `- **${f.subject}** (${f.kind}): ${f.reason}`), "",
    `Financial import closure: ${r.closure.files.length} modules; npm packages: ${r.closure.packages.length ? r.closure.packages.join(", ") : "none"}.`,
    ...(r.integrity_closure ? [`Integrity import closure (sign-in, signatures, stored hashes): ${r.integrity_closure.files.length} modules; npm packages: ${r.integrity_closure.packages.length ? r.integrity_closure.packages.join(", ") : "none"}.`] : [])].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
  let r;
  try {
    r = reviewFlags(gitSnapshot(arg("--base", "origin/main")), gitSnapshot(arg("--head", "HEAD")));
  } catch (e) {
    console.error(`financial-deps: cannot read the commits (${e.message.split("\n")[0]})`);
    process.exit(2);
  }
  console.log(process.argv.includes("--json") ? JSON.stringify(r, null, 2) : summaryMarkdown(r));
}
