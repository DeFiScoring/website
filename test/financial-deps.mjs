// Golden-fixture review flag for dependency and runtime changes (#84), and
// the integrity flag for packages behind sign-in, signatures and stored
// hashes (#578). In test/run.mjs; tests.yml also prints the flag for each PR.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closure, lockedVersions, runtimeOf, reviewFlags, gitSnapshot, summaryMarkdown, FINANCIAL, FINANCIAL_PLANNED, INTEGRITY } from "../scripts/financial-deps.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}

// ---- synthetic snapshots ----
const lock = (pkgs) => JSON.stringify({ packages: { "": {}, ...Object.fromEntries(Object.entries(pkgs).map(([k, v]) => [`node_modules/${k}`, { version: v }])) } });
const WR = (date = "2025-04-01", flags = ["nodejs_compat"]) => `{\n  // comment\n  "name": "x", "compatibility_date": "${date}",\n  "compatibility_flags": ${JSON.stringify(flags)},\n}`;
const files = (extra = {}) => ({
  "worker/lib/cap-math.js": `import { q } from "./quantity.js";\nexport const x = 1;`,
  "worker/lib/quantity.js": `export const q = 1;`,
  ...extra,
});
const snap = ({ src = files(), pkgs = { wrangler: "4.172.1", esbuild: "0.25.4", "@noble/hashes": "1.5.0", "big.js": "6.2.1" }, wr = WR(), node = "22\n" } = {}) =>
  ({ read: (f) => src[f] ?? null, lock: lock(pkgs), wranglerJsonc: wr, nodeVersion: node });

const c = closure(snap().read);
check("closure: follows relative imports from the financial roots", c.files.join() === "worker/lib/cap-math.js,worker/lib/quantity.js" && c.packages.length === 0, c);
check("lock: top-level versions only (nested node_modules ignored)",
  lockedVersions(JSON.stringify({ packages: { "node_modules/a": { version: "1" }, "node_modules/a/node_modules/b": { version: "2" }, "node_modules/@s/p": { version: "3" } } })).b === undefined
  && lockedVersions(JSON.stringify({ packages: { "node_modules/@s/p": { version: "3" } } }))["@s/p"] === "3");
check("runtime: JSONC with comments and trailing commas is read", runtimeOf(snap()).compatibility_date === "2025-04-01" && runtimeOf(snap()).compatibility_flags.join() === "nodejs_compat");

let r = reviewFlags(snap(), snap());
check("no change → no review", !r.review_required && r.flags.length === 0, r);
r = reviewFlags(snap(), snap({ pkgs: { wrangler: "4.172.1", esbuild: "0.25.4", "@noble/hashes": "1.6.0", "big.js": "6.2.1" } }));
check("a package outside the financial closure changes → no review", !r.review_required, r);
r = reviewFlags(snap(), snap({ src: files({ "worker/lib/cap-math.js": `import Big from "big.js";\nimport { q } from "./quantity.js";` }) }));
check("a package newly imported by a financial module → review (package-entered)", r.review_required && r.flags.some((f) => f.kind === "package-entered" && f.subject === "big.js"), r);
const withBig = files({ "worker/lib/quantity.js": `import Big from "big.js/big.mjs";\nexport const q = 1;` });
r = reviewFlags(snap({ src: withBig }), snap({ src: withBig, pkgs: { wrangler: "4.172.1", esbuild: "0.25.4", "@noble/hashes": "1.5.0", "big.js": "7.0.0" } }));
check("a package already in the closure changes version → review naming both versions (subpath import resolved to the package)",
  r.flags.some((f) => f.kind === "package-version" && /big\.js 6\.2\.1 → 7\.0\.0/.test(f.reason)), r);
r = reviewFlags(snap(), snap({ pkgs: { wrangler: "4.180.0", esbuild: "0.25.4", "@noble/hashes": "1.5.0", "big.js": "6.2.1" } }));
check("wrangler bump → runtime review", r.flags.some((f) => f.subject === "wrangler" && /4\.172\.1 → 4\.180\.0/.test(f.reason)), r);
r = reviewFlags(snap(), snap({ pkgs: { wrangler: "4.172.1", esbuild: "0.26.0", "@noble/hashes": "1.5.0", "big.js": "6.2.1" } }));
check("esbuild bump → runtime review", r.flags.some((f) => f.subject === "esbuild"), r);
r = reviewFlags(snap(), snap({ node: "24\n" }));
check(".node-version change → runtime review", r.flags.some((f) => f.subject === ".node-version" && /22 → 24/.test(f.reason)), r);
r = reviewFlags(snap(), snap({ wr: WR("2026-01-01") }));
check("compatibility_date change → runtime review", r.flags.some((f) => f.subject === "compatibility_date"), r);
r = reviewFlags(snap(), snap({ wr: WR("2025-04-01", ["nodejs_compat", "no_global_navigator"]) }));
check("compatibility_flags change → runtime review", r.flags.some((f) => f.subject === "compatibility_flags"), r);
r = reviewFlags(snap(), snap({ src: files({ "worker/lib/quantity.js": "export const q = 2;" }) }));
check("an edit to a financial module alone is listed for context, not flagged as a dependency change",
  !r.review_required && r.changed_financial_modules.join() === "worker/lib/quantity.js", r);
r = reviewFlags(snap(), snap({ src: files({ "worker/lib/supply-netting.js": `import Big from "big.js";\nimport { q } from "./quantity.js";` }) }));
check("a planned root landing with a package import → review (package-entered); absent before, so skipped, not an error",
  FINANCIAL_PLANNED.includes("worker/lib/supply-netting.js") && r.review_required && r.flags.some((f) => f.kind === "package-entered" && f.subject === "big.js"), r);
// Integrity closure (#578): the hash library update of PR #478 (1.8.0 → 2.4.0)
// returned no flag before INTEGRITY existed.
const signIn = files({ "worker/lib/auth.js": `import { keccak_256 } from "@noble/hashes/sha3.js";\nimport { secp256k1 } from "@noble/curves/secp256k1";\nimport { x } from "./ids.js";`, "worker/lib/ids.js": `import { sha256 } from "@noble/hashes/sha2.js";\nexport const x = 1;` });
const P = (h, c = "1.9.7") => ({ wrangler: "4.172.1", esbuild: "0.25.4", "@noble/hashes": h, "@noble/curves": c, "big.js": "6.2.1" });
r = reviewFlags(snap({ src: signIn, pkgs: P("1.8.0") }), snap({ src: signIn, pkgs: P("2.4.0") }));
check("integrity: @noble/hashes 1.8.0 → 2.4.0 behind sign-in is flagged (kind integrity), naming both versions",
  r.review_required && r.flags.some((f) => f.kind === "integrity" && f.subject === "@noble/hashes" && /1\.8\.0 → 2\.4\.0/.test(f.reason)), r.flags);
r = reviewFlags(snap({ src: signIn, pkgs: P("1.8.0") }), snap({ src: signIn, pkgs: P("1.8.0", "2.4.0") }));
check("integrity: @noble/curves 1.9.7 → 2.4.0 (PR #480) is flagged", r.flags.some((f) => f.kind === "integrity" && f.subject === "@noble/curves"), r.flags);
r = reviewFlags(snap({ src: signIn, pkgs: P("1.8.0") }), snap({ src: files({ ...signIn, "worker/lib/stripe.js": `import Big from "big.js";` }), pkgs: P("1.8.0") }));
check("integrity: a package newly imported by the billing-signature module is flagged", r.flags.some((f) => f.kind === "integrity" && f.subject === "big.js" && /now imported/.test(f.reason)), r.flags);
r = reviewFlags(snap({ src: signIn, pkgs: P("1.8.0") }), snap({ src: signIn, pkgs: P("1.8.0") }));
check("integrity: no version change → no flag", !r.review_required, r.flags);
check("integrity: the summary lists the integrity closure", /Integrity import closure/.test(summaryMarkdown(reviewFlags(snap({ src: signIn, pkgs: P("1.8.0") }), snap({ src: signIn, pkgs: P("2.4.0") })))));
check("summary: names each flagged subject", /\*\*\.node-version\*\*/.test(summaryMarkdown(reviewFlags(snap(), snap({ node: "24" })))));

// ---- the repository ----
const main = gitSnapshot("HEAD", root);
const real = closure(main.read);
const onMainRoots = FINANCIAL.filter((f) => !FINANCIAL_PLANNED.includes(f));
check("repo: every financial root not marked planned exists at HEAD", onMainRoots.every((f) => main.read(f) != null), onMainRoots.filter((f) => main.read(f) == null));
check("repo: the financial import closure imports no npm package today (so only the runtime can move the math)", real.packages.length === 0, real.packages);
const realIntegrity = closure(main.read, INTEGRITY);
check("repo: every integrity root exists at HEAD", INTEGRITY.every((f) => main.read(f) != null), INTEGRITY.filter((f) => main.read(f) == null));
check("repo: the integrity closure imports @noble/hashes and @noble/curves (so their updates are flagged)",
  realIntegrity.packages.includes("@noble/hashes") && realIntegrity.packages.includes("@noble/curves"), realIntegrity.packages);
check("repo: HEAD against itself needs no review", !reviewFlags(main, main).review_required);
const has = (ref) => { try { execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], { cwd: root, stdio: "ignore" }); return true; } catch { return false; } };
if (has("fdea314") && has("fdea314^1")) {
  const h = reviewFlags(gitSnapshot("fdea314^1", root), gitSnapshot("fdea314", root));
  check("history: merging #264 (added .node-version) is flagged for review", h.flags.some((f) => f.subject === ".node-version"), h.flags);
} else {
  console.log("SKIP  history: #264's merge commit is not in this clone");
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} financial-deps checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
