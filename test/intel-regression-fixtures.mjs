/* Regression fixtures from reproducible historical failures (INT-040, #1108).
 * Unit, integration and adversarial checks for tools/intel/regression/.
 * Offline: every replay runs on `git archive` trees from the local history in
 * scratch directories, with test/lib/net-guard.mjs preloaded in each probe.
 *   node --import ./test/lib/net-guard.mjs test/intel-regression-fixtures.mjs
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FIXTURE_SCHEMA, REPRODUCIBILITY, PENDING_REASONS, EXPECTED_SOURCES, VERDICTS,
  validateFixture, fixtureId, verdictFor, canonicalJson, sha256Hex,
} from "../tools/intel/regression/fixture.mjs";
import { replayFixture, loadFixtures, materialise, runProbe, resolveCommit, sameProgram } from "../tools/intel/regression/replay.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const reid = (f) => ({ ...f, id: fixtureId(f) });
/** The same record as it stood before anybody recorded the fix. */
const asOpen = (f) => reid({ ...f, revisions: { ...f.revisions, fixing: null }, reproducibility: { ...f.reproducibility, declared: "open" } });
const fixtures = loadFixtures();
const bySlug = Object.fromEntries(fixtures.map(({ fixture }) => [fixture.slug, fixture]));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "rf-test-"));
const TP = (n) => path.join(root, "test/fixtures/intel-regression/probes", n);

/* ---------- contract agrees with the module ---------- */
{
  const c = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/regression-fixture.v1.json"), "utf8"));
  check("contract names the schema and interface", c.schema_name === FIXTURE_SCHEMA && c.provides.includes("intel.regression-fixture.v1"));
  check("contract enums equal the module's", canonicalJson(c.reproducibility) === canonicalJson(REPRODUCIBILITY) &&
    canonicalJson(c.pending_reasons) === canonicalJson(PENDING_REASONS) && canonicalJson(c.expected_sources) === canonicalJson(EXPECTED_SOURCES) &&
    canonicalJson(c.verdicts) === canonicalJson(Object.values(VERDICTS)), c);
  check("contract marks consumed interfaces from unbuilt issues as provisional",
    c.consumes.length >= 3 && c.consumes.every((x) => x.status === "provisional" && /^INT-0\d\d$/.test(x.from)), c.consumes);
  check("expected outputs may not come from the fixed code", !EXPECTED_SOURCES.includes("fixed_code") && !EXPECTED_SOURCES.includes("fixing_revision"));
}

/* ---------- unit: the committed records ---------- */
{
  check("six committed fixtures, each valid", fixtures.length === 6 && fixtures.every(({ fixture }) => validateFixture(fixture).length === 0),
    fixtures.map(({ fixture }) => [fixture.slug, validateFixture(fixture)]));
  check("file name equals slug", fixtures.every(({ file, fixture }) => path.basename(file) === fixture.slug + ".json"));
  check("every fixture is a knowledge candidate, never admitted here", fixtures.every(({ fixture }) => fixture.knowledge_state === "knowledge-candidate"));
  check("every failing and fixing revision resolves in the local history (offline)", fixtures.every(({ fixture: f }) =>
    resolveCommit(f.revisions.failing) === f.revisions.failing && (f.revisions.fixing == null || resolveCommit(f.revisions.fixing) === f.revisions.fixing)));
  check("declared mix: 5 reproducible, 1 pending", canonicalJson(fixtures.map(({ fixture: f }) => f.reproducibility.declared).sort()) ===
    canonicalJson(["pending", "reproducible", "reproducible", "reproducible", "reproducible", "reproducible"]));
}

/* ---------- unit: validator rejects malformed and dishonest records ---------- */
{
  const base = bySlug["alert-state-threshold-shadowed"];
  const mut = (fn) => { const f = clone(base); fn(f); return reid(f); };
  const rejects = (name, f, re) => { const p = validateFixture(f); check("rejects " + name, p.some((x) => re.test(x)), p); };
  rejects("an unknown schema version", mut((f) => { f.schema = "intel.regression-fixture/2"; }), /schema: unknown version/);
  { const f = clone(base); f.expected.output = [{ kind: "health_factor", trigger: 1.5 }]; rejects("an edited expected output with a stale id (forgery)", f, /id: does not match/); }
  rejects("an expected output derived from the fixed code", mut((f) => { f.expected.derived_from = "fixed_code"; }), /independent source/);
  rejects("a reproducible case without a fixing revision", mut((f) => { f.revisions.fixing = null; }), /reproducible needs a fixing/);
  rejects("an open case that records a fix", mut((f) => { f.reproducibility.declared = "open"; }), /open means no fixing/);
  rejects("a pending case without a reason", mut((f) => { f.reproducibility.declared = "pending"; }), /pending_reason: required/);
  rejects("failing equal to fixing", mut((f) => { f.revisions.fixing = f.revisions.failing; }), /same commit/);
  rejects("an abbreviated commit", mut((f) => { f.revisions.failing = f.revisions.failing.slice(0, 8); }), /full 40-hex/);
  rejects("an unknown field", mut((f) => { f.extra = 1; }), /unknown field extra/);
  rejects("production data", mut((f) => { f.sanitization.production_data = true; }), /must all be false/);
  rejects("a probe outside the probes directory", mut((f) => { f.subject.probe = "test/fixtures/intel-regression/probes/net-attempt.mjs"; }), /subject.probe/);
  rejects("tree paths that do not cover the subject", mut((f) => { f.subject.tree_paths = ["worker/handlers"]; }), /cover every subject path/);
  rejects("path traversal in tree paths", mut((f) => { f.subject.tree_paths = ["worker/../../etc"]; }), /tree_paths: need relative/);
  rejects("a control character in the title", mut((f) => { f.title = "x\u0007y"; }), /title: malformed/);
  rejects("an admitted knowledge state", mut((f) => { f.knowledge_state = "admitted-knowledge"; }), /knowledge_state/);
  rejects("a fingerprint in the wrong format", mut((f) => { f.failure.fingerprint = "sha256:abc"; }), /fingerprint: must be/);
  for (const at of ["2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z", "2026-12-19", 20261219, ["2026-12-19T00:00:00Z"], null]) rejects(`a record time of ${JSON.stringify(at)}`, mut((f) => { f.provenance.recorded_at = at; }), /recorded_at/);
  const msgs = validateFixture(mut((f) => { f.title = "SECRET-VALUE-\u0001"; f.slug = "SECRET"; })).join(" ");
  check("validator messages never echo record values", !/SECRET/.test(msgs), msgs);
}

/* ---------- unit: verdict logic ---------- */
{
  const f = bySlug["freshness-stale-after-inclusive"];
  const good = { ok: true, output: f.expected.output }, bad = { ok: true, output: [{ wrong: true }] };
  const chain = { order: "after", parent: bad, fix_changes_subject: true };
  const v = (obs, g = f) => verdictFor(g, { ...chain, ...obs }).verdict;
  const why = (obs) => { const r = verdictFor(f, { failing: bad, fixing: good, head: good, ...chain, ...obs }); return `${r.verdict}:${r.reason}`; };
  check("the parent of the fixing revision already passes: it fixed nothing", why({ parent: good }) === "fix_not_verified:already_fixed_before_fixing_revision");
  check("a fixing revision that is not after the failing one is invalid", why({ order: "not_after" }) === "invalid:fixing_not_after_failing");
  check("an order or a parent that a shallow history hides is invalid, not assumed", why({ order: null }) === "invalid:revision_order_unknown" && why({ parent: { ok: false, error_kind: "revision_unavailable" } }) === "invalid:fixing_parent_unavailable");
  check("fails before, passes after, holds at head: reproduced", v({ failing: bad, fixing: good, head: good }) === VERDICTS.REPRODUCED);
  check("failing already matches expected: not_reproduced", v({ failing: good, fixing: good, head: good }) === VERDICTS.NOT_REPRODUCED);
  check("fixing does not match: fix_not_verified", v({ failing: bad, fixing: bad, head: good }) === VERDICTS.FIX_NOT_VERIFIED);
  check("fixed, then wrong at head: regressed_at_head", v({ failing: bad, fixing: good, head: bad }) === VERDICTS.REGRESSED_AT_HEAD);
  check("probe crash at the failing revision is invalid, not a reproduction", v({ failing: { ok: false, error_kind: "probe_crash" }, fixing: good, head: good }) === VERDICTS.INVALID);
  check("missing revision is invalid", v({ failing: { ok: false, error_kind: "revision_unavailable" }, fixing: good }) === VERDICTS.INVALID);
  check("a network attempt is a failed observation, never a match", v({ failing: bad, fixing: { ok: false, error_kind: "network_attempt" }, head: good }) === VERDICTS.FIX_NOT_VERIFIED);
  const p = bySlug["workers-builds-second-publisher"];
  check("pending is pending whatever is observed (never a pass)", v({ failing: bad, fixing: good, head: good }, p) === VERDICTS.PENDING && verdictFor(p, {}).reason === "requires_external_service");
}

/* ---------- integration: replay every committed fixture ---------- */
const run1 = fixtures.map(({ fixture }) => replayFixture(fixture, { scratch }));
{
  const got = Object.fromEntries(run1.map((r) => [r.slug, r.verdict]));
  check("alert threshold: reproduced (fails at 580e24bb, passes at 51ea9133 and HEAD)", got["alert-state-threshold-shadowed"] === "reproduced", run1[0]);
  check("EIP-1271 unsupported chain: reproduced", got["erc1271-unsupported-chain-mainnet-fallback"] === "reproduced");
  check("freshness boundary: reproduced", got["freshness-stale-after-inclusive"] === "reproduced");
  check("scenario sole zero: reproduced", got["scenario-sole-zero-exposure-throws"] === "reproduced");
  check("quota race: reproduced (40 admitted before the fix, 20 after it and at HEAD)", got["quota-concurrent-overadmission"] === "reproduced", run1.find((r) => r.slug === "quota-concurrent-overadmission"));
  const unfixed = replayFixture(asOpen(bySlug["quota-concurrent-overadmission"]), { scratch });
  check("the same record without its fix is open, and says that HEAD passes without a recorded fix", unfixed.verdict === "open" && unfixed.reason === "fixed_at_head_without_recorded_fix", unfixed);
  check("Workers Builds: pending, not run", got["workers-builds-second-publisher"] === "pending" &&
    run1.find((r) => r.slug === "workers-builds-second-publisher").observations.failing === null);
  const e = run1.find((r) => r.slug === "erc1271-unsupported-chain-mainnet-fallback").observations;
  check("the failing revision consulted another chain and wrongly verified; the fix made no call",
    e.failing.output.verified === true && e.failing.output.outbound_calls === 1 && e.fixing.output.verified === false && e.fixing.output.outbound_calls === 0, e);
  const s = run1.find((r) => r.slug === "scenario-sole-zero-exposure-throws").observations;
  check("the failing scenario revision threw RangeError; the fixing one returned a structured result", s.failing.output.threw === "RangeError" && s.fixing.output.ok === true, s);
  const run2 = fixtures.map(({ fixture }) => replayFixture(fixture, { scratch }));
  check("replay is deterministic over two runs", canonicalJson(run1) === canonicalJson(run2));
  check("scratch trees are removed after each replay", fs.readdirSync(scratch).length === 0, fs.readdirSync(scratch));
}

/* ---------- integration: the guard catches a regression ---------- */
{
  const f = bySlug["alert-state-threshold-shadowed"];
  const r = replayFixture(f, { scratch, head: f.revisions.failing });
  check("checking a head where the defect is back gives regressed_at_head", r.verdict === VERDICTS.REGRESSED_AT_HEAD, r);
}

/* ---------- adversarial ---------- */
{
  // The fixing commit only loosens the test file that the probe compares with.
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "rf-test-only-"));
  const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const put = (p, text) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text); };
  const probe = 'export default async ({ load }) => ({ ok: (await load("worker/a.js")).f() === (await load("test/a.mjs")).expected });\n', at = "tools/intel/regression/probes/p.mjs";
  g("init", "-q"); put("package.json", '{"type":"module"}'); put("worker/a.js", "export const f = () => 1;\n"); put("test/a.mjs", "export const expected = 2;\n"); put(at, probe);
  g("add", "-A"); g("commit", "-qm", "failing"); const failing = g("rev-parse", "HEAD");
  put("test/a.mjs", "export const expected = 1;\n"); g("commit", "-qam", "test only"); const testOnly = g("rev-parse", "HEAD");
  const made = (fixing) => { const x = clone(bySlug["freshness-stale-after-inclusive"]);
    Object.assign(x, { slug: "test-only", input: null, revisions: { failing, fixing, failing_basis: "x" }, subject: { paths: ["worker/a.js", "test/a.mjs"], tree_paths: ["worker/a.js", "test/a.mjs"], probe: at, probe_sha256: sha256Hex(probe) } });
    x.expected.output = { ok: true }; return reid(x); };
  const loose = replayFixture(made(testOnly), { repo, scratch });
  check("a fixing commit that only changes a test is not a fix", loose.verdict === VERDICTS.INVALID && loose.reason === "fix_changes_no_subject_code", loose);
  for (const [what, text] of [["a comment", "// now right\nexport const f = () => 1; /* 2 */\n"], ["the layout", "export const f =\n  () => 1;\n"]]) {
    g("reset", "-q", "--hard", failing); put("test/a.mjs", "export const expected = 1;\n"); put("worker/a.js", text); g("commit", "-qam", "loosened test");
    const r = replayFixture(made(g("rev-parse", "HEAD")), { repo, scratch });
    check(`a loosened test beside a change to ${what} of the subject is not a fix`, r.verdict === VERDICTS.INVALID && r.reason === "fix_changes_no_subject_code", r);
  }
  check("text in a string, and a line break after return, are part of the program", !sameProgram('f("// a");', 'f("// b");') && !sameProgram("() => { return 1; }", "() => { return\n1; }") && !sameProgram("x\n++y", "x++\ny") && !sameProgram("f(1) `", "f(1) ` // x"));
  g("reset", "-q", "--hard", failing); put("worker/a.js", "export const f = () => 2;\n"); g("commit", "-qam", "real fix");
  const real = replayFixture(made(g("rev-parse", "HEAD")), { repo, scratch });
  const viaTree = made(g("rev-parse", "HEAD")); viaTree.subject.paths = ["test/a.mjs"];
  const tree = replayFixture(reid(viaTree), { repo, scratch });
  check("a fix in a file that the subject only loads counts", tree.verdict === VERDICTS.REPRODUCED, tree);
  check("control: the same fixture with a change to the subject is reproduced", real.verdict === VERDICTS.REPRODUCED, real);
  fs.rmSync(repo, { recursive: true, force: true });
}
{
  const later = clone(bySlug["alert-state-threshold-shadowed"]);
  later.revisions.fixing = resolveCommit("HEAD");
  const rl = replayFixture(reid(later), { scratch });
  check("a later commit recorded as the fix is refused: its parent was already right", rl.verdict === VERDICTS.FIX_NOT_VERIFIED && rl.reason === "already_fixed_before_fixing_revision", rl);

  const f = clone(bySlug["freshness-stale-after-inclusive"]);
  f.expected.output = run1.find((r) => r.slug === f.slug).observations.failing.output; // copy the buggy output
  const r = replayFixture(reid(f), { scratch });
  check("an expected output copied from the failing revision is caught as not_reproduced", r.verdict === VERDICTS.NOT_REPRODUCED, r);

  const g = clone(bySlug["alert-state-threshold-shadowed"]);
  g.revisions.failing = "0123456789abcdef0123456789abcdef01234567";
  const rg = replayFixture(reid(g), { scratch });
  check("an unknown failing revision is invalid; nothing is fetched", rg.verdict === VERDICTS.INVALID && rg.observations.failing.error_kind === "revision_unavailable", rg);

  const m = materialise("HEAD", ["worker/lib"], { scratch });
  try {
    const net = runProbe(TP("net-attempt.mjs"), m.dir, null);
    check("a probe that reaches for the network yields network_attempt, not an observation", net.ok === false && net.error_kind === "network_attempt", net);
    const outside = path.join(root, "test/fixtures/intel-regression/outside/outside-module.mjs");
    const esc = runProbe(TP("escape-tree.mjs"), m.dir, { relative_escape: path.relative(m.dir, outside) });
    check("load() of a valid module outside the replay tree is refused", esc.ok === false && esc.error_kind === "probe_crash", esc);
    const imp = runProbe(TP("escape-import.mjs"), m.dir, { outside_url: pathToFileURL(outside).href });
    check("a plain import() of a valid module outside the tree is refused (permission model)", imp.ok === false && imp.error_kind === "probe_crash", imp);
    const rd = runProbe(TP("escape-fs.mjs"), m.dir, { outside_path: path.join(root, "package.json") });
    check("fs reads outside the tree are refused", rd.ok === false && rd.error_kind === "probe_crash", rd);
    const wr = runProbe(TP("write-tree.mjs"), m.dir, null);
    check("file writes are refused, even inside the tree", wr.ok === false && !fs.existsSync(path.join(m.dir, "planted.txt")), wr);
    const sp = runProbe(TP("spawn.mjs"), m.dir, null);
    check("child processes are refused", sp.ok === false, sp);
    const fg = runProbe(TP("forge-result.mjs"), m.dir, null);
    check("result lines printed by the probe cannot forge an observation", fg.ok === false && fg.error_kind === "probe_crash" && !JSON.stringify(fg).includes("forged"), fg);
    const t0 = Date.now(), hg = runProbe(TP("hang.mjs"), m.dir, null, { timeoutMs: 1500 });
    check("a probe that never returns is stopped as timeout", hg.ok === false && hg.error_kind === "timeout" && Date.now() - t0 < 10000, hg);
    const env = runProbe(TP("env-snapshot.mjs"), m.dir, null);
    check("probes see only PATH from the environment (no tokens or keys inherited)", env.ok && canonicalJson(env.output.env_keys) === canonicalJson(["PATH"]), env);
    const leak = runProbe(TP("leak-message.mjs"), m.dir, null);
    check("a probe crash reports the error class only, never its message", leak.ok === false && !/ghp_|SYNTHETIC/.test(JSON.stringify(leak)), leak);
  } finally { fs.rmSync(m.dir, { recursive: true, force: true }); }

  const tampered = clone(bySlug["scenario-sole-zero-exposure-throws"]);
  tampered.expected.output.share_before_value = "1";
  const rt = replayFixture(tampered, { scratch });
  check("a tampered fixture is refused before anything runs", rt.verdict === VERDICTS.INVALID && rt.reason === "invalid_record" && !rt.observations, rt);
}

/* ---------- a failed observation never counts as reproducing a defect ---------- */
{
  const f = bySlug["alert-state-threshold-shadowed"], open = asOpen(bySlug["quota-concurrent-overadmission"]);
  const good = { ok: true, output: f.expected.output }, bad = { ok: true, output: [{ kind: "health_factor", trigger: 1.5 }] };
  for (const kind of ["timeout", "network_attempt", "tree_path_missing", "extract_failed", "probe_crash"]) {
    const v = verdictFor(f, { failing: { ok: false, error_kind: kind }, fixing: good, head: good });
    const vo = verdictFor(open, { failing: { ok: false, error_kind: kind }, fixing: null, head: null });
    check(`failing observation ${kind}: invalid, for reproducible and open fixtures`, v.verdict === VERDICTS.INVALID && vo.verdict === VERDICTS.INVALID, [v, vo]);
  }
  check("a failed head observation is invalid, not reproduced", verdictFor(f, { failing: bad, fixing: good, head: { ok: false, error_kind: "timeout" } }).verdict === VERDICTS.INVALID);
  check("a failed fixing observation is fix_not_verified", verdictFor(f, { failing: bad, fixing: { ok: false, error_kind: "timeout" }, head: good }).verdict === VERDICTS.FIX_NOT_VERIFIED);
  const ow = { ok: true, output: open.expected.output }, ob = { ok: true, output: { limit: 20, admitted: 40 } };
  const o1 = verdictFor(open, { failing: ob, fixing: null, head: ow }), o2 = verdictFor(open, { failing: ob, fixing: null, head: ob });
  check("open fixture: fixed_at_head reported true only when HEAD gives the expected output", o1.verdict === "open" && o1.fixed_at_head === true && o2.fixed_at_head === false, [o1, o2]);

  const q = clone(open); q.subject.tree_paths = [...q.subject.tree_paths, "does/not/exist"];
  const rq = replayFixture(reid(q), { scratch });
  check("replay: an open fixture whose tree is missing at the failing revision is invalid, not open", rq.verdict === VERDICTS.INVALID && /tree_path_missing/.test(rq.reason), rq);
  const a = clone(f); a.subject.tree_paths = [...a.subject.tree_paths, "docs/release-evidence/2026-12-16-portfolio-e2e.md"];
  const ra = replayFixture(reid(a), { scratch, head: null });
  check("replay: a tree path added only by the fix makes the failing observation invalid", ra.verdict === VERDICTS.INVALID, ra);
  const pd = clone(f); pd.subject.probe_sha256 = "0".repeat(64);
  const rp = replayFixture(reid(pd), { scratch });
  check("replay: a probe edited since the fixture was recorded is invalid and not run", rp.verdict === VERDICTS.INVALID && rp.reason === "probe_changed_since_recorded" && rp.observations.failing === null, rp);
  const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("rf-scratch-")).length;
  replayFixture(bySlug["freshness-stale-after-inclusive"], { head: null });
  check("replay without a scratch dir removes the one it created", fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("rf-scratch-")).length === before);
}

/* ---------- static: tooling stays offline and internal ---------- */
{
  const dir = path.join(root, "tools/intel/regression");
  const srcs = ["fixture.mjs", "replay.mjs", "probe-host.mjs", ...fs.readdirSync(path.join(dir, "probes")).map((p) => "probes/" + p)]
    .map((p) => fs.readFileSync(path.join(dir, p), "utf8"));
  check("no tooling file fetches a URL or opens a socket (probes only stub fetch)", srcs.every((s) => !/https?:\/\/(?!mainnet-rpc\.example\/)/.test(s.replace(/\/\/.*$/gm, "")) && !/node:(net|http|https|tls|dgram)/.test(s)));
  check("the runner never calls git fetch, clone or push", !/["'](fetch|clone|push|pull)["']/.test(fs.readFileSync(path.join(dir, "replay.mjs"), "utf8")));
  const doc = fs.readFileSync(path.join(root, "docs/intel/regression-fixtures.md"), "utf8");
  check("docs name every verdict and every fixture", Object.values(VERDICTS).every((v) => doc.includes("`" + v + "`")) &&
    fixtures.every(({ fixture }) => doc.includes(fixture.slug)));
  check("docs record the provisional dependencies INT-010, INT-025, INT-034 and INT-038", ["INT-010", "INT-025", "INT-034", "INT-038"].every((x) => doc.includes(x)));
}

fs.rmSync(scratch, { recursive: true, force: true });
const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-regression-fixtures checks passed`);
process.exit(nfail ? 1 : 0);
