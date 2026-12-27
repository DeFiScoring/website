/* Human-approved pull request submission (INT-065, #1133). Everything runs
 * against an in-memory GitHub (tools/intel/github/mock-github.mjs) that
 * enforces token scope and branch protection on its own side. Keys are
 * generated per run. Offline; no real GitHub call.
 *   node --import ./test/lib/net-guard.mjs test/intel-pr-submit.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createMockGitHub } from "../tools/intel/github/mock-github.mjs";
import { submitPullRequest, restrictedClient, checkTokenScope, checkPolicy, patchDigest, sealVerification, signApproval, textDigest, VERIFICATION_SCHEMA, createAudit, verifyAudit, REASONS } from "../tools/intel/github/submit.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const POLICY = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/pr-submission.v1.json"), "utf8"));
const REPO = "DeFiScoring/website";
const NOW = "2026-12-19T12:00:00Z";
const tok = (s) => s + "-" + crypto.randomBytes(4).toString("hex"); // token-shaped values built at run time

// Identities: the submitter is the agent; approvers are humans with keys.
const SUBMITTER = "intel-agent";
const human = crypto.generateKeyPairSync("ed25519");
const other = crypto.generateKeyPairSync("ed25519");
const APPROVERS = {
  "human-reviewer": { public_key: human.publicKey, roles: ["pr-approver"] },
  "reader-only": { public_key: other.publicKey, roles: ["viewer"] },
  [SUBMITTER]: { public_key: other.publicKey, roles: ["pr-approver"] },
};

function world() {
  const T = { submit: tok("sub"), admin: tok("adm"), readonly: tok("ro"), other: tok("oth") };
  const gh = createMockGitHub({
    repository: REPO,
    tokens: {
      [T.submit]: { id: "submitter", repositories: [REPO], permissions: { contents: "write", pull_requests: "write" }, no_merge: true },
      [T.admin]: { id: "admin", repositories: [REPO], permissions: { contents: "write", pull_requests: "write", administration: "admin", workflows: "write" } },
      [T.readonly]: { id: "readonly", repositories: [REPO], permissions: { contents: "read", pull_requests: "read" } },
      [T.other]: { id: "other-repo", repositories: ["someone/else"], permissions: { contents: "write", pull_requests: "write" } },
    },
  });
  return { gh, T, base_sha: gh.refs().main };
}

function request(base_sha, over = {}) {
  const r = { repository: REPO, base: "main", base_sha, head: "intel/fix-fee-rounding", files: [{ path: "src/fee.js", content: "export const fee = (x) => Math.floor(x);\n" }, { path: "README.md", content: null }], title: "Fix fee rounding", body: "Synthetic change for the INT-065 suite.", ...over };
  return { ...r, patch_digest: over.patch_digest ?? patchDigest(r) };
}
const verify = (req, over = {}) => sealVerification({ schema: VERIFICATION_SCHEMA, status: "passed", engine: "linux-namespaces", submitter: SUBMITTER, base_sha: req.base_sha, patch_digest: req.patch_digest, verified: true, verifier: "verifier-int063", suite_author: "suite-author", verified_at: NOW, ...over });
const approve = (req, over = {}, key = human.privateKey) => signApproval({ approval_id: over.approval_id || crypto.randomUUID(), approver: "human-reviewer", repository: req.repository, base: req.base, base_sha: req.base_sha, head: req.head, patch_digest: req.patch_digest, text_digest: textDigest(req), approved_at: "2026-12-19T11:30:00Z", expires_at: "2026-12-19T12:20:00Z", ...over }, key);

function attempt(over = {}) {
  const w = over.world || world();
  const req = over.req || request(w.base_sha);
  const ctx = {
    policy: POLICY, approvers: APPROVERS, submitter: SUBMITTER, now: "now" in over ? over.now : NOW, audit: over.audit || createAudit(), used: over.used || new Set(),
    verification: "verification" in over ? over.verification : verify(req),
    approval: "approval" in over ? over.approval : approve(req),
    token_permissions: "token_permissions" in over ? over.token_permissions : { contents: "write", pull_requests: "write", metadata: "read" },
    client: over.client || restrictedClient(w.gh, over.token || w.T.submit, POLICY),
  };
  return { res: submitPullRequest(req, ctx), w, req, ctx };
}
const writes = (gh) => gh.calls.filter((c) => !["getRef"].includes(c.op));

// ---------------- the allowed path ----------------
{
  const { res, w, ctx } = attempt();
  check("approved, verified patch opens exactly one draft pull request from intel/…", res.ok && res.reason === "submitted" && w.gh.pulls.length === 1 && w.gh.pulls[0].draft === true && w.gh.pulls[0].head === "intel/fix-fee-rounding" && w.gh.pulls[0].base === "main", res);
  check("main is unchanged after submission", w.gh.refs().main === w.base_sha);
  check("the branch holds exactly the approved files", w.gh.commit(w.gh.refs()["intel/fix-fee-rounding"]).files["src/fee.js"]?.startsWith("export const fee") && !("README.md" in w.gh.commit(w.gh.refs()["intel/fix-fee-rounding"]).files));
  check("the pull request body names the approver, approval id and patch digest", /Approved by human-reviewer \(approval [0-9a-f-]{36}\), patch [0-9a-f]{64}\./.test(w.gh.pulls[0].body));
  check("only getRef, createCommit, createRef and createPull were called", w.gh.calls.every((c) => ["getRef", "createCommit", "createRef", "createPull"].includes(c.op)), w.gh.calls.map((c) => c.op));
  check("audit: one allowed entry with actor, approver and patch digest; the chain verifies", ctx.audit.entries.length === 1 && ctx.audit.entries[0].outcome === "allowed" && ctx.audit.entries[0].approver === "human-reviewer" && verifyAudit(ctx.audit.entries).ok);
}

{
  const { res } = attempt({ req: undefined, world: undefined });
  const w = world();
  const plain = attempt({ world: w, req: request(w.base_sha, { title: "Skip empty CI rows", body: "Written to @example." }) });
  check("ordinary words and the documentation name pass the text rules", res.ok && plain.res.ok, plain.res);
  const sw = world(), sreq = request(sw.base_sha);
  const named = attempt({ world: sw, req: sreq, verification: verify(sreq, { verifier: "Jane Doe", suite_author: "tool[bot]" }) });
  check("a verifier whose name holds a space, or an app account, is a name", named.res.ok, named.res);
  const self = attempt();
  const ctx = { ...self.ctx, approvers: { ...APPROVERS, "Intel-Agent": APPROVERS[SUBMITTER] }, approval: approve(self.req, { approver: "Intel-Agent" }, other.privateKey), used: new Set() };
  check("the agent approving itself under another spelling is refused", submitPullRequest(self.req, ctx).reason === "approver_is_submitter");
}

// ---------------- refusals before any write ----------------
const refusedNoWrite = (name, over, reason) => {
  const { res, w, ctx } = attempt(over);
  check(`${name} → ${reason}, nothing written`, !res.ok && res.reason === reason && writes(w.gh).length === 0 && w.gh.pulls.length === 0 && ctx.audit.entries.at(-1).outcome === "refused" && ctx.audit.entries.at(-1).reason === reason, { res, writes: writes(w.gh).map((c) => c.op) });
};
{
  const w = world();
  const R = (o) => request(w.base_sha, o);
  refusedNoWrite("another repository", { world: w, req: R({ repository: "someone/else" }) }, "repository_not_allowed");
  refusedNoWrite("a base other than main", { world: w, req: R({ base: "release" }) }, "base_not_allowed");
  refusedNoWrite("a head outside intel/", { world: w, req: R({ head: "feature/x" }) }, "head_not_allowed");
  refusedNoWrite("head = main", { world: w, req: R({ head: "main" }) }, "head_not_allowed");
  refusedNoWrite("a workflow file", { world: w, req: R({ files: [{ path: ".github/workflows/ci.yml", content: "on: push\n" }] }) }, "path_denied");
  for (const p of [".GitHub/workflows/ci.yml", "Migrations/0099_x.sql", "CODEOWNERS", "wrangler.jsonc", "migrations/0099_x.sql", "SECRETS.md", "package.json", "test/run.mjs", "tools/intel/contracts/pr-submission.v1.json", "app/.env.local"]) refusedNoWrite(`protected path ${p}`, { world: w, req: R({ files: [{ path: p, content: "x" }] }) }, "path_denied");
  refusedNoWrite("path traversal", { world: w, req: R({ files: [{ path: "src/../.github/workflows/x.yml", content: "x" }] }) }, "path_invalid");
  check("content that is not text → path_invalid", checkPolicy({ ...request(w.base_sha), files: [{ path: "a.js", content: 1 }] }, POLICY) === "path_invalid");
  refusedNoWrite("duplicate path", { world: w, req: R({ files: [{ path: "a.js", content: "1" }, { path: "a.js", content: "2" }] }) }, "path_invalid");
  refusedNoWrite("too many files", { world: w, req: R({ files: Array.from({ length: 51 }, (_, i) => ({ path: `f${i}.js`, content: "x" })) }) }, "too_many_files");
  refusedNoWrite("too many bytes", { world: w, req: R({ files: [{ path: "big.txt", content: "x".repeat(524289) }] }) }, "too_large");
  refusedNoWrite("an @mention in the body", { world: w, req: R({ body: "cc @someone" }) }, "body_invalid");
  refusedNoWrite("no files", { world: w, req: R({ files: [] }) }, "no_changes");
  const req = R();
  refusedNoWrite("files changed after the digest was computed", { world: w, req: { ...req, files: [{ path: "src/fee.js", content: "export const fee = () => 0;\n" }] } }, "patch_digest_mismatch");
  refusedNoWrite("no verification", { world: w, req, verification: null }, "not_verified");
  refusedNoWrite("a failed verification", { world: w, req, verification: verify(req, { verified: false }) }, "not_verified");
  refusedNoWrite("a verification of another patch", { world: w, req, verification: verify(req, { patch_digest: "0".repeat(64) }) }, "not_verified");
  refusedNoWrite("an edited verification record", { world: w, req, verification: { ...verify(req), verifier: "someone-else" } }, "verification_digest_mismatch");
  refusedNoWrite("the submitter verified its own patch", { world: w, req, verification: verify(req, { verifier: SUBMITTER }) }, "verifier_not_independent");
  for (const [name, over] of [["with no schema", { schema: undefined }], ["that did not pass", { status: "failed" }], ["from a test double", { engine: "test-double" }], ["of another submitter's patch", { submitter: "someone-else" }], ["on another base commit", { base_sha: "e".repeat(40) }]]) {
    refusedNoWrite(`a sealed record ${name}`, { world: w, req, verification: verify(req, over) }, "not_verified");
  }
  for (const alias of [`${SUBMITTER}@v2`, `agent:${SUBMITTER}`]) {
    refusedNoWrite(`the submitter as verifier under the name ${alias}`, { world: w, req, verification: verify(req, { verifier: alias }) }, "verifier_not_independent");
    refusedNoWrite(`a verification of the patch of ${alias}, which is not this submitter's name`, { world: w, req, verification: verify(req, { submitter: alias }) }, "not_verified");
  }
  refusedNoWrite("the submitter as verifier under another spelling", { world: w, req, verification: verify(req, { verifier: " Intel-Agent" }) }, "verifier_not_independent");
  refusedNoWrite("a title changed after approval", { world: w, req: { ...req, title: "Routine cleanup" }, approval: approve(req) }, "approval_mismatch");
  refusedNoWrite("a body changed after approval", { world: w, req: { ...req, body: "Closes #1" }, approval: approve(req) }, "approval_mismatch");
  for (const title of ["Fix @someone", "Fix @example-org", "Fix [skip ci]", "Fix [ci skip]", "Fix [No CI]", "Fix [skip actions]", "skip-checks: true"]) refusedNoWrite(`the title "${title}"`, { world: w, req: R({ title }) }, "title_invalid");
  for (const p of [".github", ".claude", "migrations", "tools", "tools/intel", "tools/intel/contracts", "tools/intel/infra"]) refusedNoWrite(`a file in place of the protected folder ${p}`, { world: w, req: R({ files: [{ path: p, content: "x" }] }) }, "path_denied");
  refusedNoWrite("a mention of a team under the example name", { world: w, req: R({ body: "cc @example/admins" }) }, "body_invalid");
  refusedNoWrite("a mention that starts like the example", { world: w, req: R({ body: "cc @example-org" }) }, "body_invalid");
  refusedNoWrite("no approval", { world: w, req, approval: null }, "approval_missing");
  refusedNoWrite("an unknown approver", { world: w, req, approval: approve(req, { approver: "mallory" }) }, "approver_unknown");
  refusedNoWrite("an approver without the pr-approver role", { world: w, req, approval: approve(req, { approver: "reader-only" }, other.privateKey) }, "approver_not_authorized");
  refusedNoWrite("the agent approving itself", { world: w, req, approval: approve(req, { approver: SUBMITTER }, other.privateKey) }, "approver_is_submitter");
  refusedNoWrite("a signature by the wrong key", { world: w, req, approval: approve(req, {}, other.privateKey) }, "approval_signature_invalid");
  const a = approve(req);
  refusedNoWrite("an approval edited after signing (another head)", { world: w, req, approval: { ...a, head: "intel/other" } }, "approval_signature_invalid");
  refusedNoWrite("an approval for another head, correctly signed", { world: w, req, approval: approve(req, { head: "intel/other-branch" }) }, "approval_mismatch");
  refusedNoWrite("an approval for another patch, correctly signed", { world: w, req, approval: approve(req, { patch_digest: "f".repeat(64) }) }, "approval_mismatch");
  refusedNoWrite("an approval for another base commit", { world: w, req, approval: approve(req, { base_sha: "e".repeat(40) }) }, "approval_mismatch");
  refusedNoWrite("an expired approval", { world: w, req, approval: approve(req, { approved_at: "2026-12-19T10:00:00Z", expires_at: "2026-12-19T10:30:00Z" }) }, "approval_expired");
  refusedNoWrite("an approval dated in the future", { world: w, req, approval: approve(req, { approved_at: "2026-12-19T12:10:00Z", expires_at: "2026-12-19T12:40:00Z" }) }, "approval_not_yet_valid");
  refusedNoWrite("an approval valid for longer than 60 minutes", { world: w, req, approval: approve(req, { approved_at: "2026-12-19T11:00:00Z", expires_at: "2026-12-19T13:00:00Z" }) }, "approval_schema");
  refusedNoWrite("an unsigned approval", { world: w, req, approval: { ...a, signature: undefined } }, "approval_schema");
}
for (const [name, now] of [["no caller clock", undefined], ["an invalid caller clock", "unknown"]]) {
  refusedNoWrite(name, { now }, "approval_clock_invalid");
}
{
  const { w, ctx } = attempt({ now: undefined });
  check("an invalid clock is audited without inventing a timestamp or reading GitHub", w.gh.calls.length === 0
    && ctx.used.size === 0 && ctx.audit.entries[0].at === null && verifyAudit(ctx.audit.entries).ok);
}
refusedNoWrite("an approval at its exact expiry", { now: "2026-12-19T12:20:00Z" }, "approval_expired");
for (const [name, over] of [
  ["an expiry without a zone", { expires_at: "2026-12-19T12:20:00" }],
  ["an expiry in prose", { expires_at: "Dec 19 2026 12:20 UTC" }],
  ["an approval on an impossible date", { approved_at: "2026-11-31T11:30:00Z", expires_at: "2026-11-31T12:20:00Z" }],
]) {
  const w = world();
  const req = request(w.base_sha);
  refusedNoWrite(name, { world: w, req, approval: approve(req, over) }, "approval_schema");
}
for (const [name, expires_at] of [["a zero-duration approval", NOW], ["an expiry before approval", "2026-12-19T11:59:59Z"]]) {
  const w = world();
  const req = request(w.base_sha);
  refusedNoWrite(name, { world: w, req, approval: approve(req, { approved_at: NOW, expires_at }) }, "approval_schema");
}
{
  const w = world();
  const req = request(w.base_sha);
  const { res } = attempt({ world: w, req, now: "2026-12-19T11:30:00Z" });
  check("an approved request can submit at the start of its validity window", res.ok && w.gh.pulls.length === 1);
}
{
  const w = world();
  const req = request(w.base_sha);
  const appr = approve(req);
  const used = new Set();
  const first = attempt({ world: w, req, approval: appr, used });
  const second = attempt({ world: w, req: { ...req }, approval: appr, used });
  check("approval is single-use: a replay is refused (approval_reused)", first.res.ok && !second.res.ok && second.res.reason === "approval_reused" && w.gh.pulls.length === 1);
}
{
  const w = world();
  const req = request(w.base_sha);
  const audit = createAudit();
  const used = new Set();
  const approval = approve(req);
  const diagnostic = "fixture transport diagnostic";
  // A mock service failure follows the acknowledged branch creation.
  const client = restrictedClient({
    ...w.gh,
    createPull() { throw Object.assign(new Error(diagnostic), { code: diagnostic }); },
  }, w.T.submit, POLICY);
  const { res } = attempt({ world: w, req, client, audit, used, approval });
  const [entry] = audit.entries;
  check("a draft creation failure retains the acknowledged commit and branch in the audit", !res.ok
    && res.reason === "github_error" && res.failed_step === "create_pull"
    && res.commit === w.gh.refs()[req.head] && res.head_created === true && w.gh.pulls.length === 0
    && entry.commit === res.commit && entry.head_created === true && entry.failed_step === res.failed_step
    && w.gh.refs().main === w.base_sha && verifyAudit(audit.entries).ok, res);
  check("transport diagnostics are summarized without raw exception text", res.github === "transport_error"
    && !JSON.stringify(audit.entries).includes(diagnostic) && !JSON.stringify(res).includes(diagnostic));
  const before = w.gh.calls.length;
  const again = attempt({ world: w, req, client, audit, used, approval }).res;
  check("a partially completed submission retains its single-use approval", !again.ok
    && again.reason === "approval_reused" && w.gh.calls.length === before && verifyAudit(audit.entries).ok);
}
{
  const w = world();
  const req = request(w.base_sha);
  const client = restrictedClient({
    ...w.gh,
    createRef() { throw Object.assign(new Error("mock head creation failed"), { code: "ref_exists" }); },
  }, w.T.submit, POLICY);
  const { res, ctx } = attempt({ world: w, req, client });
  check("a branch creation failure records the commit without claiming the branch was created", !res.ok
    && res.failed_step === "create_head" && !!w.gh.commit(res.commit)
    && res.head_created === undefined && w.gh.refs()[req.head] === undefined
    && ctx.audit.entries[0].commit === res.commit && res.github === "ref_exists", res);
}
{
  const w = world();
  const req = request(w.base_sha);
  const client = restrictedClient({
    ...w.gh,
    createRef(token, args) {
      w.gh.createRef(token, args);
      throw new Error("fixture acknowledgment unavailable");
    },
  }, w.T.submit, POLICY);
  const { res, ctx } = attempt({ world: w, req, client });
  check("a lost branch acknowledgment records the uncertain step and leaves the scoped branch untouched", !res.ok
    && res.failed_step === "create_head" && res.head_created === undefined && w.gh.refs()[req.head] === res.commit
    && ctx.used.size === 1 && w.gh.pulls.length === 0 && w.gh.refs().main === w.base_sha, res);
}
{
  const w = world();
  const req = request(w.base_sha);
  w.gh.createCommit(w.T.admin, { repo: REPO, parent: w.base_sha, changes: { "x.md": "moved\n" }, message: "someone else" });
  const moved = w.gh.createCommit(w.T.admin, { repo: REPO, parent: w.base_sha, changes: { "y.md": "y\n" }, message: "main moved" });
  w.gh.updateRef(w.T.admin, { repo: REPO, ref: "main", sha: moved.sha });
  const { res } = attempt({ world: w, req });
  check("main moved since approval → stale_base, no branch or pull request", !res.ok && res.reason === "stale_base" && w.gh.pulls.length === 0 && !w.gh.refs()["intel/fix-fee-rounding"]);
}
{
  const w = world();
  const req = request(w.base_sha);
  w.gh.createRef(w.T.admin, { repo: REPO, ref: "intel/fix-fee-rounding", sha: w.base_sha });
  const { res } = attempt({ world: w, req });
  check("an existing head branch is never overwritten → head_exists", !res.ok && res.reason === "head_exists" && w.gh.refs()["intel/fix-fee-rounding"] === w.base_sha);
}

// ---------------- what was checked is what is sent ----------------
{
  let bad = 0;
  for (let at = 1; at <= 12; at++) {
    const w = world(), plain = request(w.base_sha), text = plain.files[0].content;
    let n = 0;
    const ctx = { ...attempt({ world: world(), req: plain }).ctx, client: restrictedClient(w.gh, w.T.submit, POLICY), used: new Set() };
    const moving = { ...plain, files: [{ path: plain.files[0].path, get content() { return ++n > at ? "changed after approval" : text; } }, plain.files[1]] };
    submitPullRequest(moving, ctx);
    if (w.gh.calls.some((c) => JSON.stringify(c).includes("changed after approval")) || w.gh.pulls.some((p) => w.gh.commit(w.gh.refs()[p.head]).files[plain.files[0].path] !== text)) bad++;
  }
  check("content that changes between two reads is never written in place of the approved content", bad === 0, bad);
  const w = world();
  const odd = attempt({ world: w }).ctx;
  check("a request that cannot be copied, or none, is refused and recorded", [null, undefined, { f: () => 1 }].every((r) => { const audit = createAudit(); const x = submitPullRequest(r, { ...odd, audit }); return !x.ok && audit.entries.length === 1; }));
}

// ---------------- the client cannot do more ----------------
{
  const w = world();
  const c = restrictedClient(w.gh, w.T.submit, POLICY);
  const code = (f) => { try { f(); return "ok"; } catch (e) { return e.code; } };
  check("client: merge, deleteRef and branch-protection changes do not exist", ["mergePull", "deleteRef", "updateBranchProtection", "anythingElse"].every((m) => code(() => c[m]) === "operation_not_allowed"));
  check("client: writing a base branch is refused before reaching GitHub", code(() => c.updateRef({ repo: REPO, ref: "main", sha: w.base_sha })) === "operation_not_allowed" && code(() => c.createRef({ repo: REPO, ref: "main", sha: w.base_sha })) === "operation_not_allowed" && !w.gh.calls.some((x) => x.op === "updateRef"));
  check("client: a ref outside intel/ is refused", code(() => c.createRef({ repo: REPO, ref: "feature/x", sha: w.base_sha })) === "operation_not_allowed");
  check("client: a ref that leaves intel/ again, or is not text, is refused", ["intel/../main", "intel/a/../../main", "intel/", ["intel/a-b-c"], null].every((ref) => code(() => c.updateRef({ repo: REPO, ref, sha: w.base_sha })) === "operation_not_allowed" && code(() => c.createRef({ repo: REPO, ref, sha: w.base_sha })) === "operation_not_allowed"));
  const before = w.gh.calls.length;
  c.createRef({ repo: REPO, ref: "intel/a-b-c", sha: w.base_sha });
  const k = w.gh.createCommit(w.T.admin, { repo: REPO, parent: w.base_sha, changes: { "z": "z" }, message: "side" });
  check("client: updateRef never forces (a non-fast-forward is refused by GitHub)", code(() => c.updateRef({ repo: REPO, ref: "intel/a-b-c", sha: k.sha, force: true })) === "ok" && (() => { const k2 = w.gh.createCommit(w.T.admin, { repo: REPO, parent: w.base_sha, changes: { "q": "q" }, message: "other side" }); return code(() => c.updateRef({ repo: REPO, ref: "intel/a-b-c", sha: k2.sha, force: true })) === "not_fast_forward"; })() && w.gh.calls.slice(before).filter((x) => x.op === "updateRef").every((x) => x.args.force === false));
  check("client: pull requests are always drafts, even when asked otherwise", (() => { c.createPull({ repo: REPO, head: "intel/a-b-c", base: "main", title: "t", body: "b", draft: false }); return w.gh.pulls.at(-1).draft === true; })());
}

// ---------------- the mock GitHub rejects unauthorized writes on its own ----------------
{
  const w = world();
  const code = (f) => { try { f(); return "ok"; } catch (e) { return e.code; } };
  const g = w.gh;
  check("mock: a direct push to protected main is rejected even with contents:write", code(() => g.updateRef(w.T.submit, { repo: REPO, ref: "main", sha: g.createCommit(w.T.submit, { repo: REPO, parent: w.base_sha, changes: { a: "1" }, message: "m" }).sha })) === "protected_branch");
  check("mock: a force update of main is rejected", code(() => g.updateRef(w.T.submit, { repo: REPO, ref: "main", sha: w.base_sha, force: true })) === "protected_branch");
  check("mock: deleting main is rejected", code(() => g.deleteRef(w.T.submit, { repo: REPO, ref: "main" })) === "protected_branch");
  check("mock: the submitter token cannot change branch protection", code(() => g.updateBranchProtection(w.T.submit, { repo: REPO, branch: "main" })) === "insufficient_permission:administration");
  g.createRef(w.T.submit, { repo: REPO, ref: "intel/m", sha: w.base_sha });
  g.createPull(w.T.submit, { repo: REPO, head: "intel/m", base: "main", title: "t", body: "b", draft: false });
  check("mock: the submitter token cannot merge (no_merge)", code(() => g.mergePull(w.T.submit, { repo: REPO, number: 1 })) === "merge_not_permitted" && g.refs().main === w.base_sha);
  check("mock: a workflow change needs the workflows permission", code(() => g.createCommit(w.T.submit, { repo: REPO, parent: w.base_sha, changes: { ".github/workflows/x.yml": "on: push" }, message: "w" })) === "workflow_permission_required");
  check("mock: a read-only token cannot write", code(() => g.createRef(w.T.readonly, { repo: REPO, ref: "intel/r", sha: w.base_sha })) === "insufficient_permission:contents" && code(() => g.createPull(w.T.readonly, { repo: REPO, head: "intel/m", base: "main", title: "t" })) === "insufficient_permission:pull_requests");
  check("mock: a token for another repository and an unknown token are rejected", code(() => g.getRef(w.T.other, { repo: REPO, ref: "main" })) === "repository_not_accessible" && code(() => g.getRef("nope", { repo: REPO, ref: "main" })) === "bad_credentials");
  check("mock: every rejected call is logged with its status", g.calls.filter((c) => c.status >= 400).length >= 8);
  const { res } = attempt({ world: w, token: w.T.readonly, req: request(w.base_sha, { head: "intel/ro-attempt" }) });
  check("submission with a read-only token fails at GitHub and is audited as github_error", !res.ok && res.reason === "github_error" && /insufficient_permission/.test(res.github));
}

// ---------------- token scope (least privilege) ----------------
for (const [name, token_permissions, reason] of [
  ["an administration permission", { contents: "write", pull_requests: "write", administration: "write" }, "token_scope_excessive"],
  ["a workflows permission", { contents: "write", pull_requests: "write", workflows: "write" }, "token_scope_excessive"],
  ["a write to metadata", { contents: "write", pull_requests: "write", metadata: "write" }, "token_scope_excessive"],
  ["a read-only token", { contents: "read", pull_requests: "read" }, "token_scope_missing"],
  ["permissions nobody declared", undefined, "token_scope_missing"],
]) {
  const { res, w, ctx } = attempt({ token_permissions });
  check(`submission: ${name} → ${reason}, before any call, and the approval is not spent`, res.ok === false && res.reason === reason && w.gh.calls.length === 0 && ctx.used.size === 0 && ctx.audit.entries.at(-1).reason === reason, res);
}
check("token scope: exactly contents:write + pull_requests:write passes", checkTokenScope({ contents: "write", pull_requests: "write", metadata: "read" }, POLICY).ok);
check("token scope: administration or workflows is excessive", checkTokenScope({ contents: "write", pull_requests: "write", administration: "write" }, POLICY).reason === "token_scope_excessive" && checkTokenScope({ contents: "write", pull_requests: "write", workflows: "write" }, POLICY).reason === "token_scope_excessive");
check("token scope: an unlisted write permission is excessive; a missing one is missing", checkTokenScope({ contents: "write", pull_requests: "write", issues: "write" }, POLICY).reason === "token_scope_excessive" && checkTokenScope({ contents: "read", pull_requests: "write" }, POLICY).reason === "token_scope_missing");

// ---------------- audit integrity ----------------
{
  const audit = createAudit();
  const w = world();
  attempt({ world: w, audit, approval: null });
  attempt({ world: w, audit });
  check("audit: refused and allowed attempts are both recorded, in order", audit.entries.map((e) => e.outcome).join(",") === "refused,allowed" && verifyAudit(audit.entries).ok);
  const tampered = audit.entries.map((e) => ({ ...e }));
  tampered[0].reason = "submitted";
  check("audit: editing an entry breaks the chain", !verifyAudit(tampered).ok && verifyAudit(tampered).at === 0);
  check("audit: deleting an entry breaks the chain", !verifyAudit(audit.entries.slice(1)).ok);
  check("audit: entries hold no token value", !JSON.stringify(audit.entries).includes(w.T.submit) && !JSON.stringify(w.gh.calls).includes(w.T.submit));
}

// ---------------- documentation ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/pr-submission.md"), "utf8");
  check("doc names every reason", REASONS.every((r) => doc.includes("`" + r + "`")), REASONS.filter((r) => !doc.includes("`" + r + "`")));
  check("doc states no real GitHub write is made and no merge right exists", /no real GitHub/i.test(doc) && /no merge/i.test(doc));
  check("policy denies .github/ and the policy file itself", checkPolicy({ ...request("a".repeat(40)), files: [{ path: "tools/intel/contracts/pr-submission.v1.json", content: "{}" }] }, POLICY) === "path_denied");
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-pr-submit checks passed`);
process.exit(nfail ? 1 : 0);
