import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createAudit, patchDigest, sealVerification, submitPullRequest } from '../tools/intel/github/submit.mjs';
import { SUITE_SCHEMA, VERIFICATION_SCHEMA, suiteDigest, verifyPatch } from '../tools/intel/lib/patch-verification.mjs';
import { RESULT_SCHEMA } from '../tools/intel/sandbox/sandbox.mjs';

const contract = JSON.parse(readFileSync(new URL('../tools/intel/contracts/patch-verification.v1.json', import.meta.url)));
const policy = JSON.parse(readFileSync(new URL('../tools/intel/contracts/pr-submission.v1.json', import.meta.url)));
const repo = mkdtempSync('/tmp/intel-patch-fixture-');
const filename = 'src/rate.mjs';
const executable = 'src/bin/probe.sh';
const git = (...args) => execFileSync('/usr/bin/git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const contents = (multiplier) => `const multiplier = ${multiplier};\nconsole.log(Number(process.argv[2]) * multiplier);\n`;
let passed = 0;
let failed = 0;
async function check(name, verify) {
  try {
    await verify();
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}\n${error.stack}`);
  }
}

try {
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Synthetic Fixture');
  mkdirSync(join(repo, 'src'));
  mkdirSync(join(repo, 'src/bin'));
  writeFileSync(join(repo, filename), contents(2));
  writeFileSync(join(repo, executable), '#!/bin/sh\nexit 0\n');
  git('add', filename, executable);
  git('update-index', '--chmod=+x', executable);
  git('commit', '-m', 'Synthetic baseline');
  const base_sha = git('rev-parse', 'HEAD').trim();
  writeFileSync(join(repo, filename), contents(8));
  git('add', filename);
  git('commit', '-m', 'Synthetic unrelated revision');
  const unrelatedHead = git('rev-parse', 'HEAD').trim();
  writeFileSync(join(repo, filename), contents(9));
  writeFileSync(join(repo, 'untracked.txt'), 'outside the pinned checkout');

  const suite = {
    schema: SUITE_SCHEMA, synthetic: true, suite_id: 'fixture-rate', author: 'fixture-suite-author',
    source_paths: [filename], patch_paths: [filename, 'src/note.txt'],
    cases: [
      { case_id: 'double-input', argv: ['/usr/bin/node', '/work/src/rate.mjs', '2'],
        baseline: { exit_code: 0, stdout: '4\n' }, candidate: { exit_code: 0, stdout: '6\n' } },
      { case_id: 'odd-input', argv: ['/usr/bin/node', '/work/src/rate.mjs', '7'],
        baseline: { exit_code: 0, stdout: '14\n' }, candidate: { exit_code: 0, stdout: '21\n' } },
    ],
  };
  function request(files = [{ path: filename, content: contents(3) }], changes = {}) {
    const patch = { synthetic: true, submitter: 'fixture-submitter', repository: 'DeFiScoring/website',
      base: 'main', base_sha, head: 'intel/fixture-patch', files, title: 'Synthetic rate change', body: 'Synthetic patch for review.', ...changes };
    return { ...patch, patch_digest: patchDigest(patch) };
  }
  const completed = (stdout, extra = {}) => ({
    schema: RESULT_SCHEMA, backend: 'linux-namespaces', status: 'completed', exit_code: 0,
    stdout, stderr: '', stdout_truncated: false, stderr_truncated: false, ...extra,
  });
  function fixtureLaunch(seen = []) {
    // The mock interprets only the fixture's integer literal. No patch is executed
    // on the host, and no admission evidence can be produced from this runner.
    return async (sandboxPolicy, argv, { backend }) => {
      const workspace = sandboxPolicy.filesystem.workspace;
      assert.equal(backend, 'linux-namespaces');
      assert.equal(sandboxPolicy.network, 'none');
      assert.equal(sandboxPolicy.filesystem.output, null);
      assert.equal(sandboxPolicy.time.deadline_ms, contract.limits.deadline_ms_per_launch);
      assert.equal(argv.length, 3);
      assert.equal(argv[1], '/work/src/rate.mjs');
      assert(!existsSync(join(workspace, '.git')));
      assert(!existsSync(join(workspace, 'untracked.txt')));
      const source = readFileSync(join(workspace, filename), 'utf8');
      const multiplier = Number(/^const multiplier = ([0-9]+);/m.exec(source)[1]);
      seen.push({ workspace, multiplier, args: argv.slice(2), note: existsSync(join(workspace, 'src/note.txt')) });
      return completed(`${Number(argv[2]) * multiplier}\n`);
    };
  }
  function options(over = {}) {
    return { repo, policy, suite, approved_suite_sha256: suiteDigest(suite), verifier: 'fixture-verifier',
      authorize: (actor, scope) => actor === 'fixture-verifier' && scope.action === 'verify_patch' && scope.repository === 'DeFiScoring/website',
      launch: fixtureLaunch(), ...over };
  }
  const report = await verifyPatch(request(), options());
  await check('contract and INT-065 verification digest agree; a test double yields no admission evidence', () => {
    assert.equal(contract.schema, VERIFICATION_SCHEMA);
    assert.equal(contract.suite_schema, SUITE_SCHEMA);
    assert.equal(report.schema, VERIFICATION_SCHEMA);
    assert.equal(report.status, 'passed');
    assert.equal(report.verified, false);
    assert.equal(report.engine, 'test-double');
    assert.equal(report.patch_digest, request().patch_digest);
    assert.equal(report.suite_sha256, suiteDigest(suite));
    assert.equal(report.digest, sealVerification(report).digest);
  });
  await check('isolated scoped checkouts use the historical Git commit, not current or dirty contents', async () => {
    const seen = [];
    const result = await verifyPatch(request([{ path: filename, content: contents(3) }, { path: 'src/note.txt', content: 'fixture note' }]),
      options({ launch: fixtureLaunch(seen) }));
    assert.equal(result.status, 'passed');
    assert.equal(result.base_sha, base_sha);
    assert.deepEqual(seen.map(({ multiplier, note }) => [multiplier, note]), [[2, false], [2, false], [3, true], [3, true]]);
    assert.equal(new Set(seen.map(({ workspace }) => workspace)).size, 2);
    assert(seen.every(({ workspace }) => !existsSync(workspace)));
    assert.equal(readFileSync(join(repo, filename), 'utf8'), contents(9));
    assert.equal(git('rev-parse', 'HEAD').trim(), unrelatedHead);
  });
  await check('a folder or file whose name starts with an underscore can be verified', async () => {
    const note = { path: '_changelog/1.md', content: 'note' };
    const wide = { ...suite, patch_paths: [filename, note.path] };
    const result = await verifyPatch(request([{ path: filename, content: contents(3) }, note]), options({ suite: wide, approved_suite_sha256: suiteDigest(wide) }));
    assert.equal(result.status, 'passed', result.reason);
  });
  await check('the host can lend a toolchain folder read-only; the receipt names it and a bad one is refused', async () => {
    const seen = [];
    const launch = async (sandboxPolicy, argv, how) => { seen.push(sandboxPolicy.filesystem.extra_readonly); return fixtureLaunch()(sandboxPolicy, argv, how); };
    const result = await verifyPatch(request(), options({ launch, toolchain: ['/opt/tools'] }));
    assert.equal(result.status, 'passed');
    assert.deepEqual(result.toolchain, ['/opt/tools']);
    assert(seen.length === 4 && seen.every((folders) => folders.join() === '/opt/tools'));
    for (const bad of ['/opt/tools', [1], Array(5).fill('/opt/a')]) assert.equal((await verifyPatch(request(), options({ toolchain: bad }))).reason, 'invalid_toolchain');
    assert.equal((await verifyPatch(request([{ path: filename, content: contents(3) }], { toolchain: ['/etc'] }), options())).toolchain, undefined);
  });
  await check('a program that is not there is not reported as a missing sandbox, and nothing launched means no engine', async () => {
    const launch = async () => ({ schema: RESULT_SCHEMA, backend: 'linux-namespaces', status: 'setup-failed', code: 'command-not-started' });
    assert.equal((await verifyPatch(request(), options({ launch }))).reason, 'command_not_started');
    const refused = await verifyPatch(request(), options({ authorize: null }));
    assert.deepEqual([refused.engine, refused.verified], ['none', false]);
  });
  await check('restricted host umask keeps the checkout private and sandbox files readable and executable', async () => {
    const expandedSuite = { ...suite, source_paths: [filename, executable] };
    const seen = [];
    const mode = (path) => statSync(path).mode & 0o777;
    const observe = fixtureLaunch();
    const previousMask = process.umask(0o077);
    try {
      const receipt = await verifyPatch(request(), options({
        suite: expandedSuite,
        approved_suite_sha256: suiteDigest(expandedSuite),
        launch: (sandboxPolicy, argv, context) => {
          const workspace = sandboxPolicy.filesystem.workspace;
          seen.push([
            mode(dirname(workspace)), mode(workspace), mode(join(workspace, 'src')),
            mode(join(workspace, 'src/bin')), mode(join(workspace, filename)), mode(join(workspace, executable)),
          ]);
          return observe(sandboxPolicy, argv, context);
        },
      }));
      assert.equal(receipt.status, 'passed');
      const expectedModes = [0o700, 0o755, 0o755, 0o755, 0o644, 0o755];
      assert.deepEqual(seen, Array.from({ length: 4 }, () => expectedModes));
    } finally {
      process.umask(previousMask);
    }
  });
  for (const multiplier of [0, 4, 10]) {
    await check(`seeded wrong multiplier ${multiplier} is rejected`, async () => {
      const result = await verifyPatch(request([{ path: filename, content: contents(multiplier) }]), options());
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason, 'candidate_mismatch');
      assert.equal(result.verified, false);
      assert.deepEqual(result.checks.map(({ phase, status }) => [phase, status]),
        [['baseline', 'matched'], ['baseline', 'matched'], ['candidate', 'mismatch']]);
    });
  }
  await check('a failing baseline refuses the candidate test rather than assigning it a regression', async () => {
    const seen = [];
    const result = await verifyPatch(request(undefined, { base_sha: unrelatedHead }), options({ launch: fixtureLaunch(seen) }));
    assert.equal(result.status, 'refused');
    assert.equal(result.reason, 'baseline_mismatch');
    assert.equal(seen.length, 1);
  });
  await check('pinning a Git object other than a commit refuses execution', async () => {
    const blob = git('rev-parse', `HEAD:${filename}`).trim();
    const result = await verifyPatch(request(undefined, { base_sha: blob }), options());
    assert.equal(result.reason, 'checkout_unavailable');
    assert.deepEqual(result.checks, []);
  });
  await check('a byte-identical replacement is refused as a no-op', async () => {
    const result = await verifyPatch(request([{ path: filename, content: contents(2) }]), options());
    assert.equal(result.reason, 'no_changes_applied');
    assert.deepEqual(result.checks, []);
  });
  for (const [name, change, code] of [
    ['unauthorized changed file', { path: 'src/other.mjs', content: 'fixture' }, 'path_outside_suite'],
    ['production CI workflow', { path: '.github/workflows/sample.yml', content: 'fixture' }, 'invalid_request'],
    ['test manifest', { path: 'test/manifest.json', content: 'fixture' }, 'path_denied'],
    ['relative parent', { path: 'src/../rate.mjs', content: 'fixture' }, 'invalid_request'],
    ['held-out evaluator artifact', { path: 'tools/intel/bench/answers.synthetic.v1.json', content: 'fixture' }, 'invalid_request'],
  ]) await check(`policy refuses ${name} before checkout execution`, async () => {
    let called = false;
    const result = await verifyPatch(request([change]), options({ launch: async () => { called = true; } }));
    assert.equal(result.reason, code);
    assert.equal(result.verified, false);
    assert.equal(called, false);
  });
  await check('a candidate cannot be evaluated by its submitter or by their suite', async () => {
    const selfSuite = { ...suite, author: 'fixture-submitter' };
    for (const over of [{ verifier: 'fixture-submitter' }, { suite: selfSuite, approved_suite_sha256: suiteDigest(selfSuite) }]) {
      const result = await verifyPatch(request(), options({ ...over, authorize: () => true }));
      assert.equal(result.reason, 'verifier_not_independent');
      assert.deepEqual(result.checks, []);
    }
  });
  await check('missing host authorization, an altered suite and an altered patch are separately refused', async () => {
    assert.equal((await verifyPatch(request(), options({ authorize: undefined }))).reason, 'access_denied');
    const edited = structuredClone(suite);
    edited.cases[0].candidate.stdout = '4\n';
    assert.equal((await verifyPatch(request(), options({ suite: edited }))).reason, 'unapproved_suite');
    const changed = request();
    changed.files[0].content = contents(7);
    assert.equal((await verifyPatch(changed, options())).reason, 'patch_digest_mismatch');
  });
  await check('runner setup failure is a refusal, with no fallback or later case execution', async () => {
    const seen = [];
    const result = await verifyPatch(request(), options({ launch: async (sandboxPolicy) => {
      seen.push(sandboxPolicy.filesystem.workspace);
      return completed('', { status: 'setup-failed', exit_code: null });
    } }));
    assert.equal(result.status, 'refused');
    assert.equal(result.reason, 'sandbox_unavailable');
    assert.equal(result.checks[0].runner_status, 'setup-failed');
    assert.equal(seen.length, 1);
    assert.equal(existsSync(seen[0]), false);
  });
  await check('the default launcher either verifies the sandboxed fixture or refuses without a fallback', async () => {
    const smokeSuite = { ...suite, cases: [{
      case_id: 'read-scoped-source', argv: ['/bin/sh', '-c', 'cat /work/src/rate.mjs'],
      baseline: { exit_code: 0, stdout: contents(2) }, candidate: { exit_code: 0, stdout: contents(3) },
    }] };
    const result = await verifyPatch(request(), options({
      suite: smokeSuite, approved_suite_sha256: suiteDigest(smokeSuite), launch: undefined,
    }));
    assert.equal(result.engine, 'linux-namespaces');
    if (result.status === 'refused') {
      assert.equal(result.reason, 'sandbox_unavailable');
      assert.equal(result.verified, false);
      assert.equal(result.checks.length, 1);
      console.log(`    Live checkout probe unavailable: ${result.checks[0].runner_status}`);
    } else {
      assert.equal(result.status, 'passed');
      assert.equal(result.verified, true);
      assert.equal(result.checks.length, 2);
      // The submitter accepts exactly this record: it stops at the next step, the missing human approval.
      const sent = request();
      const policy65 = JSON.parse(readFileSync(new URL('../tools/intel/contracts/pr-submission.v1.json', import.meta.url), 'utf8'));
      const submit = (verification) => submitPullRequest(sent, { policy: policy65, approvers: {}, submitter: sent.submitter, now: '2026-12-19T12:00:00Z', audit: createAudit(), used: new Set(), verification, approval: null, client: {} }).reason;
      assert.equal(submit(result), 'approval_missing');
      assert.equal(submit(report), 'not_verified');
    }
  });
  await check('Node itself verifies the patch in the real sandbox, from wherever it is installed, or the refusal says why', async () => {
    const bin = realpathSync(process.execPath), home = dirname(dirname(bin));
    const live = { ...suite, cases: suite.cases.map((c) => ({ ...c, argv: [bin, ...c.argv.slice(1)] })) };
    const result = await verifyPatch(request(), options({ launch: undefined, suite: live, approved_suite_sha256: suiteDigest(live), toolchain: home.startsWith('/opt/') ? [home] : [] }));
    if (result.reason === 'sandbox_unavailable' || result.reason === 'command_not_started') {
      assert.equal(result.verified, false);
      console.log(`    Live Node run unavailable: ${result.reason}`);
    } else {
      assert.deepEqual([result.status, result.verified, result.engine, result.checks.length], ['passed', true, 'linux-namespaces', 4], JSON.stringify(result));
      const wrong = await verifyPatch(request([{ path: filename, content: contents(4) }]), options({ launch: undefined, suite: live, approved_suite_sha256: suiteDigest(live), toolchain: home.startsWith('/opt/') ? [home] : [] }));
      assert.deepEqual([wrong.status, wrong.reason, wrong.verified], ['rejected', 'candidate_mismatch', false]);
      console.log('    Live Node run: verified');
    }
  });
  await check('an expected output with truncation or stderr cannot pass', async () => {
    for (const extra of [{ stdout_truncated: true }, { stderr_truncated: true }, { stderr: 'fixture warning' }]) {
      const result = await verifyPatch(request(), options({ launch: async () => completed('4\n', extra) }));
      assert.equal(result.reason, 'baseline_mismatch');
      assert(!JSON.stringify(result).includes('fixture warning'));
    }
  });
  await check('a runner does not receive expectations, and a candidate cannot alter later observations', async () => {
    const before = suite.cases[1].argv[2];
    const runFixture = fixtureLaunch();
    const result = await verifyPatch(request(), options({ launch: (...args) => {
      assert.equal(args.length, 3);
      assert.equal(args[1].length, 3);
      assert.deepEqual(args[2], { backend: 'linux-namespaces' });
      const pending = runFixture(...args);
      args[1][2] = '99';
      return pending;
    } }));
    assert.equal(result.status, 'passed');
    assert.equal(suite.cases[1].argv[2], before);
    assert(!JSON.stringify(result).includes('21\\n'));
  });
} finally {
  rmSync(repo, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
