import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from './bench.js';
import { ALWAYS_EXCLUDED } from '../code/snapshot.mjs';
import { checkPolicy, patchDigest, sealVerification, sha256 } from '../github/submit.mjs';
import { defaultPolicy, RESULT_SCHEMA, run, validateCommand } from '../sandbox/sandbox.mjs';
import { sameActor as sameId } from "./identity.mjs";

// Case does not make another person, as in submit.mjs and gates.mjs.
export const VERIFICATION_SCHEMA = 'intel.patch-verification.v1';
export const SUITE_SCHEMA = 'intel.patch-verification-suite.v1';
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REVISION = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const PATH = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.@+-]*)*$/; // _changelog/, __tests__/
const MAX_SOURCE_FILES = 128;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_CASES = 20;
const MAX_OUTPUT_BYTES = 16 * 1024;
const DEADLINE_MS = 5_000;

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
function validPath(path) {
  if (!matches(PATH, path) || path.length > 240) return false;
  const lower = path.toLowerCase();
  return !lower.startsWith('tools/intel/bench/') && !ALWAYS_EXCLUDED.some((pattern) => pattern.test(lower));
}
const validPaths = (paths) => Array.isArray(paths) && paths.length > 0 && paths.length <= MAX_SOURCE_FILES
  && [...paths].every(validPath) && new Set(paths).size === paths.length;

export const suiteDigest = (suite) => sha256(canonical(suite));

function expectation(value) {
  return value && Number.isInteger(value.exit_code) && value.exit_code >= 0 && value.exit_code <= 125
    && typeof value.stdout === 'string' && Buffer.byteLength(value.stdout) <= MAX_OUTPUT_BYTES;
}

function validSuite(suite) {
  return suite?.schema === SUITE_SCHEMA && suite.synthetic === true && matches(ID, suite.suite_id)
    && matches(ID, suite.author) && validPaths(suite.source_paths) && validPaths(suite.patch_paths)
    && Array.isArray(suite.cases) && suite.cases.length > 0 && suite.cases.length <= MAX_CASES
    && [...suite.cases].every((testCase) => matches(ID, testCase?.case_id) && !validateCommand(testCase.argv)
      && testCase.argv.length <= 16 && testCase.argv.every((arg) => Buffer.byteLength(arg) <= 4096)
      && expectation(testCase.baseline) && expectation(testCase.candidate))
    && new Set(suite.cases.map(({ case_id }) => case_id)).size === suite.cases.length;
}

function readTree(repo, revision) {
  const git = (args, maxBuffer) => execFileSync('/usr/bin/git', ['-C', repo, ...args], {
    maxBuffer, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
  if (git(['cat-file', '-t', revision], 1024).toString().trim() !== 'commit') throw new Error('not_commit');
  const listing = git(['ls-tree', '-r', '-z', '--long', revision], MAX_SOURCE_BYTES).toString().split('\0');
  const entries = new Map();
  for (const row of listing) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, type, oid, size] = row.slice(0, tab).split(/\s+/);
    entries.set(row.slice(tab + 1), { mode, type, oid, size: Number(size) });
  }
  return { entries, read: (entry) => git(['cat-file', 'blob', entry.oid], MAX_SOURCE_BYTES) };
}

function collectSources(repo, revision, sourcePaths, changes) {
  const { entries, read } = readTree(repo, revision);
  const changed = new Map(changes.map((file) => [file.path, file.content]));
  const paths = new Set([...sourcePaths, ...changed.keys()]);
  if (paths.size > MAX_SOURCE_FILES) throw new Error('scope_too_large');
  const before = new Map();
  let bytes = 0;
  for (const path of paths) {
    const entry = entries.get(path);
    if (!entry) {
      if (sourcePaths.includes(path) || !changed.has(path) || changed.get(path) === null
        || [...entries.keys(), ...paths].some((p) => p !== path && (p.startsWith(path + '/') || path.startsWith(p + '/')))) {
        throw new Error('path_unavailable');
      }
      continue;
    }
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || !Number.isSafeInteger(entry.size)) {
      throw new Error('unsupported_source');
    }
    bytes += entry.size;
    if (bytes > MAX_SOURCE_BYTES) throw new Error('scope_too_large');
    const text = read(entry);
    if (text.includes(0) || !Buffer.from(text.toString('utf8')).equals(text)) throw new Error('unsupported_source');
    before.set(path, { content: text, mode: entry.mode === '100755' ? 0o755 : 0o644 });
  }
  const after = new Map(before);
  let applied = 0;
  for (const [path, replacement] of changed) {
    const prior = before.get(path);
    if (replacement === null) {
      after.delete(path);
      applied++;
    } else {
      const content = Buffer.from(replacement, 'utf8');
      if (!prior?.content.equals(content)) {
        after.set(path, { content, mode: prior?.mode ?? 0o644 });
        applied++;
      }
    }
  }
  if (!applied) throw new Error('no_changes_applied');
  return { before, after };
}

function writeCheckout(root, files) {
  // The private scratch parent protects the host copy. Inside the mount,
  // the sandbox's execution user needs to traverse directories and read files.
  const directories = new Set([root]);
  for (const path of files.keys()) {
    let directory = root;
    for (const part of path.split('/').slice(0, -1)) {
      directory = join(directory, part);
      directories.add(directory);
    }
  }
  for (const directory of directories) {
    mkdirSync(directory, { mode: 0o700 });
    chmodSync(directory, 0o755);
  }
  for (const [path, { content, mode }] of files) {
    const target = join(root, path);
    writeFileSync(target, content, { mode: 0o600, flag: 'wx' });
    chmodSync(target, mode);
  }
}

async function runCase(launch, workspace, toolchain, testCase, phase) {
  const policy = defaultPolicy();
  policy.filesystem.extra_readonly = [...toolchain];
  policy.filesystem.workspace = workspace;
  policy.time.deadline_ms = DEADLINE_MS;
  policy.output_limit_bytes = MAX_OUTPUT_BYTES;
  let observation;
  try {
    observation = await launch(policy, [...testCase.argv], { backend: 'linux-namespaces' });
  } catch {
    return { case_id: testCase.case_id, phase, status: 'unavailable', runner_status: 'runner_error' };
  }
  if (observation?.schema !== RESULT_SCHEMA || observation.backend !== 'linux-namespaces'
    || observation.status !== 'completed') {
    return { case_id: testCase.case_id, phase, status: 'unavailable', runner_status: observation?.status ?? 'invalid_result',
      ...(observation?.code === 'command-not-started' ? { runner_code: 'command-not-started' } : {}) };
  }
  const expected = testCase[phase];
  const matched = observation.exit_code === expected.exit_code && observation.stdout === expected.stdout
    && observation.stdout_truncated === false && observation.stderr_truncated === false && observation.stderr === '';
  return { case_id: testCase.case_id, phase, status: matched ? 'matched' : 'mismatch', exit_code: observation.exit_code };
}

/**
 * Verify a whole-file patch against an authorized suite on an exact local Git commit.
 * `toolchain` lists folders of the host that the cases need, read-only, such as
 * an interpreter outside /usr. The host decides; a patch cannot ask for one.
 * The sandbox policy refuses folders that may hold credentials or host state.
 */
export async function verifyPatch(request, options = {}) {
  const { repo, policy, suite, approved_suite_sha256, verifier, authorize, toolchain = [], launch = run } = options;
  const checks = [];
  // Nothing was launched, so no engine verified anything.
  const engineUsed = () => (!checks.length ? 'none' : launch === run ? 'linux-namespaces' : 'test-double');
  let inputs = {};
  const finish = (status, reason) => sealVerification({
    schema: VERIFICATION_SCHEMA, ...inputs, status, reason, checks, engine: engineUsed(),
    verified: status === 'passed' && engineUsed() === 'linux-namespaces',
  });

  let patch;
  let cases;
  try {
    patch = structuredClone(request);
    cases = structuredClone(suite);
  } catch {
    return finish('refused', 'invalid_request');
  }
  if (patch?.synthetic !== true || !matches(ID, patch.submitter) || !matches(ID, verifier)
    || typeof repo !== 'string' || !repo || !matches(REVISION, patch.base_sha)
    || !matches(DIGEST, patch.patch_digest) || !Array.isArray(patch.files)
    || ![...patch.files].every((file) => file && validPath(file.path)
      && (file.content === null || typeof file.content === 'string' && !file.content.includes('\0')))) {
    return finish('refused', 'invalid_request');
  }
  inputs = { verifier, submitter: patch.submitter, base_sha: patch.base_sha, patch_digest: patch.patch_digest };
  if (sameId(verifier, patch.submitter) || sameId(cases?.author, patch.submitter)) return finish('refused', 'verifier_not_independent');
  if (!validSuite(cases)) return finish('refused', 'invalid_suite');
  const suite_sha256 = suiteDigest(cases);
  if (suite_sha256 !== approved_suite_sha256) return finish('refused', 'unapproved_suite');
  inputs = { ...inputs, suite_sha256, suite_id: cases.suite_id, suite_author: cases.author };
  let allowed = false;
  try {
    allowed = authorize?.(verifier, Object.freeze({ ...inputs, action: 'verify_patch', repository: patch.repository })) === true;
  } catch {
    // The host owns identity and authorization for a verification request.
  }
  if (!allowed) return finish('refused', 'access_denied');
  if (!Array.isArray(toolchain) || toolchain.length > 4 || !toolchain.every((folder) => typeof folder === 'string')) return finish('refused', 'invalid_toolchain');
  if (toolchain.length) inputs = { ...inputs, toolchain: [...toolchain] };

  let policyProblem;
  try { policyProblem = checkPolicy(patch, policy); } catch { return finish('refused', 'invalid_policy'); }
  if (policyProblem) return finish('refused', policyProblem);
  if (patchDigest(patch) !== patch.patch_digest) return finish('refused', 'patch_digest_mismatch');
  const scope = new Set(cases.patch_paths);
  if (patch.files.some(({ path }) => !scope.has(path))) return finish('refused', 'path_outside_suite');

  let checkouts;
  try { checkouts = collectSources(repo, patch.base_sha, cases.source_paths, patch.files); } catch (error) {
    return finish('refused', error.message === 'no_changes_applied' ? 'no_changes_applied' : 'checkout_unavailable');
  }

  let root;
  let baseline;
  let candidate;
  try {
    root = mkdtempSync('/tmp/intel-patch-verification-');
    chmodSync(root, 0o700);
    baseline = join(root, 'baseline');
    candidate = join(root, 'candidate');
    writeCheckout(baseline, checkouts.before);
    writeCheckout(candidate, checkouts.after);
    for (const [phase, workspace] of [['baseline', baseline], ['candidate', candidate]]) {
      for (const testCase of cases.cases) {
        const check = await runCase(launch, workspace, inputs.toolchain ?? [], testCase, phase);
        checks.push(check);
        if (check.status === 'unavailable') return finish('refused', check.runner_code ? 'command_not_started' : 'sandbox_unavailable');
        if (check.status === 'mismatch') return finish(phase === 'baseline' ? 'refused' : 'rejected', `${phase}_mismatch`);
      }
    }
    return finish('passed', 'checks_matched');
  } catch {
    return finish('refused', 'checkout_unavailable');
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}
