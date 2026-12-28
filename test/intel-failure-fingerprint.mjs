/* Normalised failure fingerprints (INT-037, #1105): positive, negative and
 * adversarial cases on synthetic INT-007 artifacts.
 *
 * Acceptance: distinct failures remain distinct; a repeated failure
 * deduplicates. Also: retries stay separate occurrences, an ingest replay adds
 * nothing, credential-shaped messages and forged links are refused, a
 * tampered replay is reported rather than merged, and the annotated artifact
 * is still a valid INT-007 artifact.
 *
 * Standalone, offline: node --no-warnings test/intel-failure-fingerprint.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  ALGORITHM, NOISE, normalizeMessage, credentialShapes, basisOf, fingerprintOf, readArtifact, annotateArtifact,
  FailureCatalogue, describe, unsafeText, identifiesFailure,
} from "../tools/intel/lib/failure-fingerprint.mjs";
import { NOISE as INT010_NOISE } from "../tools/intel/lib/failures.mjs";
import { safeText } from "../tools/intel/ci/safe-text.mjs";
import { validateArtifact, testKey, assertionKey, record } from "../tools/intel/ci/schema.mjs";
import { artifact, jsonl, beta, alphaPass, REPO, OTHER_REPO, C1, C2, C3 } from "./fixtures/intel-failure-fingerprint/build.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

// Pinned so an accidental change to the algorithm or the basis encoding shows up.
const GOLDEN = "40936e4b7db2a1f89ce87e9950dc954a813f3b65c45b22a722b59231dd471aa1";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const text = (a) => jsonl(artifact(a));
const fpsOf = (a) => readArtifact(text(a)).occurrences.map((o) => o.fingerprint);
const one = (a) => { const r = readArtifact(text(a)); return r.occurrences.length === 1 ? r.occurrences[0].fingerprint : r; };

/* ---------- the base failure and its repeats ---------- */
const BASE = { run_id: "2001", attempt: 1, commit: C1, tests: [alphaPass(), beta()] };
const RETRY = { run_id: "2001", attempt: 2, commit: C1, minute: 7,
  tests: [alphaPass(), beta("rejects: expected 3 got 4 after 340 ms at 2026-12-19T02:07:13.120Z (run /actions/runs/900/attempts/2)")] };
// Another run on main, another commit; another failure comes first, so the beta failure's ordinal and record id change.
const MAIN = { run_id: "2002", attempt: 1, commit: C2, event: "push", trust: "trusted-default-branch", minute: 30,
  tests: [{ suite: "gamma", path: "test/gamma.mjs", assertions: [{ name: "parses", outcome: "failed" }], failures: [{ assertion: 0, kind: "assertion", message: "parses" }] },
    beta("rejects: expected 3 got 4 after 1.5s at 2026-12-19T01:30:02Z (run /actions/runs/905/job/44)")] };

{
  const r = readArtifact(text(BASE));
  check("valid INT-007 artifact reads with one occurrence and nothing refused", r.ok && r.occurrences.length === 1 && r.refused.length === 0, r);
  const o = r.occurrences[0];
  check("fingerprint is 64 lowercase hex (fits INT-007's failure.fingerprint)", /^[0-9a-f]{64}$/.test(o.fingerprint), o.fingerprint);
  check("basis carries the INT-007 test and assertion keys, not record ids",
    o.basis.test_key === testKey({ repository: REPO, source_path: "test/beta.mjs", suite: "beta" })
      && o.basis.assertion_key === assertionKey({ test_key: o.basis.test_key, name: "rejects", occurrence: 1 })
      && Object.keys(o.basis).sort().join() === "assertion_key,kind,message,test_key"
      && !Object.values(o.basis).some((v) => /^(prv|run|att|job|tst|asr|fal)_[0-9a-f]{24}$/.test(String(v))), o.basis);
  check("basis message has run noise replaced and the numbers kept", o.basis.message === "rejects: expected 3 got 4 after <duration> at <time> (run /actions/runs/<id>)", o.basis.message);
  check("occurrence records run, attempt, commit, trust, job and assertion identity",
    o.where.run_id === "2001" && o.where.attempt === 1 && o.where.commit === C1 && o.where.source_trust === "untrusted-pull-request" && o.where.job === "test" && o.assertion.name === "rejects" && o.assertion.source_line === 9, o);
  check("golden: the fingerprint of a fixed basis does not drift",
    fingerprintOf({ test_key: "tk_000000000000000000000000", assertion_key: null, kind: "exit_code", message: "exit code 1" }) === GOLDEN, fingerprintOf({ test_key: "tk_000000000000000000000000", assertion_key: null, kind: "exit_code", message: "exit code 1" }));
}

{
  const fBase = one(BASE), fRetry = readArtifact(text(RETRY)).occurrences[0].fingerprint;
  const fMain = readArtifact(text(MAIN)).occurrences.find((o) => o.test.suite === "beta").fingerprint;
  check("repeat: a retry attempt with other times, durations and run URL has the same fingerprint", fBase === fRetry, { fBase, fRetry });
  check("repeat: another run, commit, event and ordinal has the same fingerprint", fBase === fMain, { fBase, fMain });

  const cat = new FailureCatalogue();
  const a1 = cat.add(text(BASE)), a2 = cat.add(text(RETRY)), a3 = cat.add(text(MAIN));
  check("catalogue adds 1 + 1 + 2 occurrences", a1.added === 1 && a2.added === 1 && a3.added === 2, [a1, a2, a3]);
  const g = cat.group(fBase);
  check("dedup: the three beta occurrences form one group", g && g.count === 3 && g.runs === 2, g);
  check("dedup: the retry stays a separate occurrence (retried_in_run)", g.retried_in_run === true && g.occurrences.filter((o) => o.run_id === "2001").map((o) => o.attempt).join() === "1,2", g.occurrences);
  check("dedup: the group lists both commits and the trust mix", JSON.stringify(g.commits) === JSON.stringify([C1, C2]) && g.trust.trusted === 1 && g.trust.untrusted === 2, g);
  check("no root cause is inferred", cat.groups().every((x) => x.root_cause === null));
  const again = cat.add(text(BASE));
  check("ingest replay: re-adding the same artifact adds nothing", again.added === 0 && again.duplicates === 1 && cat.group(fBase).count === 3, again);
  check("catalogue holds 2 groups (beta, gamma)", cat.groups().length === 2, cat.groups().map((x) => x.suite));

  const rev = new FailureCatalogue();
  for (const a of [MAIN, RETRY, BASE, BASE]) rev.add(text(a));
  check("groups() is the same whatever the order of adds", JSON.stringify(rev.groups()) === JSON.stringify(cat.groups()), null);
}

/* ---------- distinct failures stay distinct ---------- */
{
  const fBase = one(BASE);
  const variants = {
    "another suite name, same file": { run_id: "3001", tests: [{ ...beta(), suite: "beta-two" }] },
    "same suite name, another file": { run_id: "3002", tests: [{ ...beta(), path: "test/beta-two.mjs" }] },
    "same test, another assertion": { run_id: "3003", tests: [{ ...beta(), assertions: [{ name: "accepts", outcome: "passed" }, { name: "rejects empty", outcome: "failed" }] }] },
    "same assertion name, second occurrence": { run_id: "3004", tests: [{ ...beta(), assertions: [{ name: "rejects", outcome: "passed" }, { name: "rejects", outcome: "failed" }] }] },
    "same assertion, another number in the message": { run_id: "3005", tests: [beta("rejects: expected 3 got 5 after 12ms")] },
    "same test and text, a suite-level timeout instead of the assertion": { run_id: "3006", tests: [{ ...beta(), failures: [{ assertion: null, kind: "timeout", message: "rejects: expected 3 got 4 after 12ms at 2026-12-19T00:00:01Z (run /actions/runs/900/job/1)" }] }] },
    "another repository, same path, suite and message": { run_id: "3007", repository: OTHER_REPO, tests: [beta()] },
  };
  const seen = new Map([[fBase, "base"]]);
  for (const [name, a] of Object.entries(variants)) {
    const f = one(a);
    check(`distinct: ${name} → its own fingerprint`, typeof f === "string" && !seen.has(f), { f, clash: seen.get(f) });
    seen.set(f, name);
  }
  // Suite-level failures (no assertion): the same text in two suites is two failures; the same suite twice is one.
  const suiteFail = (suite, run_id) => ({ run_id, tests: [{ suite, path: `test/${suite}.mjs`, assertions: [], failures: [{ assertion: null, kind: "exit_code", message: "exit code 1" }] }] });
  const s1 = one(suiteFail("delta", "3101")), s2 = one(suiteFail("epsilon", "3102")), s3 = one(suiteFail("delta", "3103"));
  check("suite-level: 'exit code 1' in two suites stays distinct", s1 !== s2, [s1, s2]);
  check("suite-level: the same suite-level failure in two runs deduplicates", s1 === s3, [s1, s3]);
  const cat = new FailureCatalogue();
  for (const a of [BASE, ...Object.values(variants)]) cat.add(text(a));
  check("catalogue keeps 8 groups for base + 7 distinct variants", cat.groups().length === 8 && cat.groups().every((x) => x.count === 1), cat.groups().map((x) => x.count));
}

/* ---------- normalisation is narrow ---------- */
{
  check("noise: commit SHA, UUID, temp path and local port normalise",
    normalizeMessage("at 3f2a9c1d0e8b7a65 id 123e4567-e89b-12d3-a456-426614174000 in /tmp/x-1/y.json on 127.0.0.1:43123")
      === "at <sha> id <uuid> in <tmp> on 127.0.0.1:<port>", normalizeMessage("at 3f2a9c1d0e8b7a65 id 123e4567-e89b-12d3-a456-426614174000 in /tmp/x-1/y.json on 127.0.0.1:43123"));
  check("noise: plain numbers, short hex words and names are kept", normalizeMessage("expected 1000 got 999 for 'cafe' in alpha") === "expected 1000 got 999 for 'cafe' in alpha");
  check("noise: whitespace collapses, so reflowed text dedups", normalizeMessage("a\n  b\tc ") === "a b c");
  check("noise rules match INT-010's list (8 rules, same placeholders)", NOISE.length === 8 && NOISE.map((n) => n[2]).join() === "<time>,<time>,<duration>,<uuid>,<sha>,/actions/runs/<id>,<tmp>,$1:<port>");
}

/* ---------- refusals ---------- */
{
  const leaky = { run_id: "4001", tests: [beta("rejects: token ghp_" + "A".repeat(30) + " was not accepted")] };
  const r = readArtifact(text(leaky));
  check("refuse: a credential-shaped message gets no fingerprint", r.ok && r.occurrences.length === 0 && r.refused[0].code === "message_unsanitized" && r.refused[0].labels.includes("github-token"), r.refused);
  check("refuse: the refusal names the record and the shape, never the text", !JSON.stringify(r.refused).includes("ghp_"), r.refused);
  for (const [label, msg] of [["private-key", "-----BEGIN RSA PRIVATE KEY----- x"], ["aws-key", "id AKIAABCDEFGHIJKLMNOP"], ["email", "mail ops@example.com"], ["url-credentials", "https://u:p4ss@host.example/x"], ["assignment", "api_key=abcd1234"], ["jwt", "eyJhbGciOiJI.eyJzdWIiOiIx.abcdefghijkl"]]) {
    check(`refuse: ${label} shape detected`, credentialShapes(msg).includes(label), credentialShapes(msg));
  }
  check("accept: INT-010/INT-015 redaction markers are not credential shapes", credentialShapes("token [REDACTED:github-token] and Bearer [REDACTED:bearer]").length === 0);
  const ann = annotateArtifact(text(leaky));
  check("refuse: annotate leaves a refused failure's fingerprint null", ann.ok && ann.text.includes('"fingerprint":null'), null);

  // A failure that cites an assertion which passed: INT-007 accepts the link; this library refuses it.
  const recs = artifact({ run_id: "4002", tests: [{ suite: "beta", path: "test/beta.mjs", assertions: [{ name: "accepts", outcome: "passed" }, { name: "rejects", outcome: "failed" }], failures: [{ assertion: 0, kind: "assertion", message: "accepts" }] }] });
  const forged = readArtifact(jsonl(recs));
  check("refuse: a failure citing a passed assertion (forged assertion identity)", forged.ok && forged.refused.length === 1 && forged.refused[0].code === "assertion_not_failed", forged);

  const bad = artifact({ run_id: "4003", tests: [beta()] });
  bad[bad.length - 1] = { ...bad[bad.length - 1], id: "fal_" + "0".repeat(24) };
  const cat = new FailureCatalogue();
  const res = cat.add(jsonl(bad));
  check("reject: an artifact with a forged record id adds nothing", !res.ok && res.added === 0 && cat.groups().length === 0 && res.errors.some((e) => e.code === "id_mismatch" || e.code === "id_forged" || /id/.test(e.code)), res.errors);
  const unk = artifact({ run_id: "4004", tests: [beta()] });
  unk[unk.length - 1] = { ...unk[unk.length - 1], root_cause: "flaky" };
  const res2 = cat.add(jsonl(unk));
  check("reject: an unknown field (e.g. an invented root_cause) adds nothing", !res2.ok && res2.added === 0, res2.errors);
  check("reject: diagnostics carry no record value", !JSON.stringify([res.errors, res2.errors]).includes("flaky") && !JSON.stringify(res.errors).includes("rejects"));

  // Tampered replay: same run, attempt and ordinal (so the same occurrence id) with another message.
  const cat2 = new FailureCatalogue();
  cat2.add(text(BASE));
  const fBase = one(BASE);
  const tampered = cat2.add(text({ ...BASE, tests: [alphaPass(), beta("rejects: expected 3 got 9")] }));
  check("tamper: same occurrence id, other message → occurrence_conflict, not merged", tampered.added === 0 && tampered.conflicts[0]?.code === "occurrence_conflict" && cat2.groups().length === 1 && cat2.group(fBase).count === 1, tampered);

  // Collision guard (white box): a group already holds this fingerprint with another basis.
  const cat3 = new FailureCatalogue();
  cat3.byFingerprint.set(fBase, { fingerprint: fBase, algorithm: ALGORITHM, basis: basisOf({ test_key: "tk_" + "f".repeat(24), assertion_key: null, kind: "crash", message: "other" }), occurrences: new Map() });
  const col = cat3.add(text(BASE));
  check("collision: a fingerprint whose basis differs from its group is refused, not merged", col.added === 0 && col.conflicts[0]?.code === "fingerprint_collision", col);
}

/* ---------- annotated artifacts stay valid INT-007 ---------- */
{
  const t = text(MAIN);
  const ann = annotateArtifact(t);
  const v = validateArtifact(ann.text);
  check("annotate: the result is still a valid INT-007 artifact", ann.ok && v.ok, v.errors);
  const before = t.split("\n").filter(Boolean).map((l) => JSON.parse(l).id), after = ann.text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  check("annotate: no record id changes", JSON.stringify(before) === JSON.stringify(after.map((r) => r.id)));
  const fp = after.filter((r) => r.schema === "ci-intel/failure/1").map((r) => r.fingerprint);
  check("annotate: every failure carries its fingerprint", fp.length === 2 && fp.every((f) => /^[0-9a-f]{64}$/.test(f)) && fp.includes(one(BASE)), fp);
  check("annotate: an already-annotated artifact reads to the same fingerprints", JSON.stringify(readArtifact(ann.text).occurrences.map((o) => o.fingerprint)) === JSON.stringify(readArtifact(t).occurrences.map((o) => o.fingerprint)));
}

/* ---------- the neighbours on main: INT-010, INT-015 and the emitter ---------- */
{
  check("noise: the rules are INT-010's, one by one and in the same order", JSON.stringify(NOISE.map(([, re, to]) => [String(re), to])) === JSON.stringify(INT010_NOISE.map(([re, to]) => [String(re), to])), INT010_NOISE.map(String));
  // Assembled here, so that no credential shape is written in this file.
  const secrets = { stripe: "sk" + "_live_" + "a1B2".repeat(7), google: "AI" + "za" + "b3C4d".repeat(7), npm: "npm" + "_" + "x9Y8".repeat(9) };
  for (const [name, s] of Object.entries(secrets)) {
    const r = readArtifact(text({ ...BASE, tests: [beta(`rejects: used ${s} here`)] }));
    check(`refuse: a ${name} key gets no fingerprint, though the fixed shapes miss it`, credentialShapes(s).length === 0 && r.occurrences.length === 0 && r.refused[0].code === "message_unsanitized" && !JSON.stringify(r).includes(s), r.refused);
  }
  check("accept: ordinary messages and names are not taken for secrets", ["rejects: expected 3 got 4", "worker/lib/aLongCamelCaseIdentifierName42.js: not found", "sha256 " + "0a".repeat(32)].every((m) => unsafeText(m).length === 0));
  const suiteOnly = (message, assertion = null) => readArtifact(text({ ...BASE, tests: [{ ...beta(), failures: [{ assertion, kind: assertion === null ? "crash" : "assertion", message }] }] })).occurrences[0].basis;
  const held = safeText("password=hunter2hunter2");
  check("the emitter's marker for a withheld text is recognised", /^\(text withheld: /.test(held) && identifiesFailure(suiteOnly(held)) === false && identifiesFailure(suiteOnly(held, 1)) === false, held);
  check("an exit code alone does not name a suite-level failure", ["exit code 1", "exit code -1", "Process completed with exit code 2."].every((m) => identifiesFailure(suiteOnly(m)) === false));
  check("a reason does, and so does a failed assertion", identifiesFailure(suiteOnly("TypeError: x is not a function")) && identifiesFailure(suiteOnly("exit code 1", 1)));
}

/* ---------- contract and CLI ---------- */
{
  const file = path.join(root, "tools/intel/contracts/failure-fingerprint.v1.json");
  const onDisk = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  check("contract file matches describe() (regenerate with the CLI's --write-contract)", onDisk === JSON.stringify(describe(), null, 2) + "\n");
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "ffp-"));
  const a = path.join(dir, "a.jsonl"), b = path.join(dir, "b.jsonl");
  fs.writeFileSync(a, text(BASE)); fs.writeFileSync(b, text(RETRY));
  const cli = spawnSync(process.execPath, ["tools/intel/lib/fingerprint-cli.mjs", a, b, a], { cwd: root, encoding: "utf8" });
  let out = null; try { out = JSON.parse(cli.stdout); } catch {}
  check("CLI groups artifacts: exit 0, one group of 2, one duplicate reported", cli.status === 0 && out?.groups?.length === 1 && out.groups[0].count === 2 && out.files[2].duplicates === 1, { status: cli.status, err: cli.stderr.slice(0, 300) });
  fs.writeFileSync(b, "{not json\n");
  const cli2 = spawnSync(process.execPath, ["tools/intel/lib/fingerprint-cli.mjs", a, b], { cwd: root, encoding: "utf8" });
  check("CLI exits 1 when an artifact is rejected", cli2.status === 1, cli2.status);
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed + failed} passed`);
suiteResult(passed, failed);
