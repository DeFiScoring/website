#!/usr/bin/env node
// tools/intel/local/passages.mjs: proposes a passage of a git repository as
// knowledge (INT-052 #1120, INT-028 #1096, INT-025 #1093).
//
//   node tools/intel/local/passages.mjs check   --repo DIR --trusted-ref REF --repository NAME --commit SHA --path P --lines A-B --kind KIND [--workspace DIR]
//   node tools/intel/local/passages.mjs propose <the same without that> --workspace DIR --heads DIR --submitter ID [--first-heads]
//   node tools/intel/local/passages.mjs verify  --repo DIR --trusted-ref REF --workspace DIR --heads DIR [--item ID]
//
// The text is read from the commit's object, never from the working tree, and
// only if the commit can be reached from the ref the caller trusts. What may be
// read is the repository index's decision (repo-index-policy.v1.json): secret
// files, held-out evaluation material, vendored and generated files, links,
// submodules and binary files are refused there.
//
// A proposal cites collected evidence: CI runs of the same commit of the same
// repository that are on record in the workspace. Without one it is refused.
// Nothing here collects a run or writes evidence. `check` looks for that
// evidence only when it is given the workspace.
//
// `propose` stores the candidate, records where it comes from and submits it.
// That is all it can do. A rights steward and a reviewer, neither of them the
// submitter, still have to decide. Their decision names a digest, and that
// digest covers the text, the path, the commit and the lines together.
//
// `--first-heads` says once that logs which already have events are to be
// trusted as they are, because no head was ever recorded for them. A first
// proposal that was stopped before it kept the heads needs it too. It changes
// nothing once a head is recorded.
//
// `verify` reads the repository again. A passage is `current` only when the
// lines it cites are still the same lines at the trusted ref.
//
// The report names paths, lines and digests, never the text.
// Exit codes: 0 done, 1 refused or failed, 2 wrong usage.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import AUTHZ from "../contracts/reviewer-authz.v1.json" with { type: "json" };
import { isSafePath, pinnedSnapshot } from "../code/repo-index.mjs";
import { git, resolveCommit } from "../code/snapshot.mjs";
import { ADMISSION_CONTRACT, itemIdFor } from "../lib/admission.mjs";
import { checkCandidate } from "../lib/candidate-check.mjs";
import { createCas, storeArtifact } from "../lib/cas.mjs";
import { citedLinesHoldAt, digestOf, injectionSuspect } from "../lib/context.js";
import { canonicalIdFor } from "../lib/crosswalk.js";
import { isHeldoutRecord } from "../lib/heldout-policy.js";
import { classifyText } from "../lib/redaction.js";
import { candidateBytes, recordFrom } from "../lib/release-publish.mjs";
import { guardedKnowledge, openHeads } from "./heads.mjs";
import { openWorkspace, WorkspaceError } from "./workspace.mjs";

/** The program's own name in the logs. It is a processor of every item it submits, so it can never review one. */
export const PROCESSOR = "passage-producer";
export const PASSAGE_FIELDS = Object.freeze(["commit", "line_end", "line_start", "path", "text"]);
const MAX_EVIDENCE = 16;
const SYSTEM = "git", MEDIA_TYPE = "application/json";
const COMMIT = /^[0-9a-f]{40}$/, REPOSITORY = /^[a-z0-9][a-z0-9_.-]{0,99}(?:\/[a-z0-9][a-z0-9_.-]{0,99}){0,3}$/;
const TRUSTED_REF = /^refs\/(?:heads|remotes|tags)\/(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.\/-]{0,199}$/;
// Each of these makes git read another repository, or another history, than the one named.
const GIT_REDIRECTS = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE"];
const refuse = (code, message) => { throw new WorkspaceError(code, message); };
const lf = (t) => t.replace(/\r\n?/g, "\n");
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/** One repository as seen from a ref the caller trusts. Commits are indexed once each. */
export function openSource({ repo, trustedRef, env = process.env }) {
  const set = GIT_REDIRECTS.find((n) => env[n] !== undefined);
  if (set) refuse("git-environment", `${set} is set, so git would not read the repository named`);
  if (typeof trustedRef !== "string" || !TRUSTED_REF.test(trustedRef)) refuse("bad-trusted-ref", "name a full ref, such as refs/remotes/origin/main; a commit id is not one");
  const out = (...args) => git(repo, args).toString().trim();
  let tip;
  try { tip = resolveCommit(repo, trustedRef); } catch { refuse("no-trusted-ref", `${trustedRef} is not in the repository`); }
  // Grafts give a commit other parents, which would make any commit reachable.
  if (fs.existsSync(path.resolve(repo, out("rev-parse", "--git-path", "info/grafts")))) refuse("grafts", "the repository rewrites its history with info/grafts");
  const snapshots = new Map();
  return {
    tip,
    snapshot(commit) {
      if (typeof commit !== "string" || !COMMIT.test(commit)) refuse("bad-commit", "a commit is named by its full 40-character id");
      let found = null;
      try { found = resolveCommit(repo, commit); } catch { /* refused below */ }
      if (found !== commit) refuse("commit-not-found", "the repository has no such commit");
      try { git(repo, ["merge-base", "--is-ancestor", commit, tip]); } catch { refuse("commit-not-trusted", `the commit cannot be reached from ${trustedRef}`); }
      if (!snapshots.has(commit)) snapshots.set(commit, pinnedSnapshot(repo, commit));
      return snapshots.get(commit);
    },
  };
}

const ruleFor = (snapshot, p) => (isSafePath(p) ? snapshot.excluded().find((x) => x.path === p)?.rule : "unsafe-path");

/** The cited lines of one file at one commit, as a record's data. Line ends are normalised to LF, as every reader of a citation does. */
export function readPassage(source, { commit, path: file, line_start, line_end }) {
  const snapshot = source.snapshot(commit);
  const rule = ruleFor(snapshot, file);
  if (rule) refuse("path-excluded", rule);
  const whole = snapshot.read(file);
  if (whole === undefined) refuse("path-not-found", "the commit has no such file");
  if (!Number.isSafeInteger(line_start) || !Number.isSafeInteger(line_end) || line_start < 1 || line_end < line_start) refuse("bad-range", "lines are A-B, counted from 1");
  const lines = lf(whole).replace(/\n$/, "").split("\n");
  if (line_end > lines.length) refuse("range-outside-file", `the file has ${lines.length} lines`);
  const text = lines.slice(line_start - 1, line_end).join("\n");
  if (!text.trim()) refuse("empty-passage", "the lines hold no text");
  return { text, path: file, commit, line_start, line_end };
}

/**
 * The candidate for one passage, or a refusal. The release check runs over the
 * whole set of a release, so one bad record would stop every other: what it
 * would block is refused here, before anybody reviews it.
 */
export async function makePassage(source, { repository, kind, ...where }) {
  if (typeof repository !== "string" || !REPOSITORY.test(repository)) refuse("bad-repository", "name the repository in lower case, such as owner/name");
  if (!AUTHZ.knowledge_kinds.includes(kind)) refuse("unknown-kind", `a kind that a reviewer may decide: ${AUTHZ.knowledge_kinds.join(", ")}`);
  const data = readPassage(source, where);
  if (isHeldoutRecord({ provenance: data })) refuse("heldout-evaluation", "the file is evaluation material");
  const c = classifyText(data.text);
  if (c.disposition !== "accept") refuse("withheld", [...new Set(c.findings.map((f) => f.detector))].sort().join(", "));
  const range = `L${data.line_start}-L${data.line_end}`, uri = `${repository}@${data.commit}/${data.path}#${range}`;
  const record_id = canonicalIdFor("knowledge", SYSTEM, uri);
  const candidate = { record_id, kind, title: `${data.path}:${range}`.slice(-200), data };
  const bytes = candidateBytes(candidate), digest = digestOf(new TextDecoder().decode(bytes));
  const item_id = itemIdFor(kind, record_id);
  // The release's own check. Only the approval, which does not exist yet, is assumed.
  const record = recordFrom(JSON.parse(new TextDecoder().decode(bytes)), { item_id, admission_seq: 1 });
  const res = await checkCandidate({ records: [{ record, digest }], admissions: new Map([[record.provenance.candidate_id, { state: "admitted", submitter_id: "submitter", processor_id: PROCESSOR, reviewer_id: "reviewer", approved_digest: digest }]]) });
  if (!res.ok) refuse(res.blocked.every((f) => f.code === "record-data-value") ? "passage-too-long" : "release-would-block", [...new Set(res.blocked.map((f) => `${f.detector}:${f.code}`))].sort().join(", "));
  return {
    item_id, record_id, kind, digest, bytes, data, uri, repository,
    // The whole file at the commit: `git show <commit>:<path> | sha256sum` gives it again.
    file_digest: digestOf(source.snapshot(data.commit).read(data.path)),
    text_digest: digestOf(data.text),
    injection_suspect: injectionSuspect(data.text),
  };
}

/** Where the block of lines stands in a text, as { line_start, line_end }, or null. */
function findLines(text, block) {
  const at = `\n${lf(text)}\n`.indexOf(`\n${block}\n`);
  if (at < 0) return null;
  const line_start = lf(text).slice(0, at).split("\n").length;
  return { line_start, line_end: line_start + block.split("\n").length - 1 };
}

/**
 * A record's data against the repository, read again. ok only for "current".
 *   not-in-commit   its own commit does not hold this text there: the record is false
 *   unverifiable    its commit is missing, not reachable or not readable (reason)
 *   moved           the same lines stand elsewhere at the trusted ref (at)
 *   edited, deleted, excluded   at the trusted ref
 */
export function verifyPassage(source, data) {
  if (!isObj(data) || Object.keys(data).sort().join() !== PASSAGE_FIELDS.join() || typeof data.text !== "string") return { ok: false, status: "not-a-passage" };
  try {
    if (readPassage(source, data).text !== data.text) return { ok: false, status: "not-in-commit" };
  } catch (e) {
    if (!(e instanceof WorkspaceError)) throw e;
    return ["path-not-found", "bad-range", "range-outside-file", "empty-passage"].includes(e.code) ? { ok: false, status: "not-in-commit", reason: e.code } : { ok: false, status: "unverifiable", reason: e.code };
  }
  const now = source.snapshot(source.tip);
  if (citedLinesHoldAt(now)({ provenance: data, text: data.text })) return { ok: true, status: "current" };
  if (ruleFor(now, data.path)) return { ok: false, status: "excluded" };
  const here = now.read(data.path);
  for (const p of [data.path, ...now.paths().filter((x) => x !== data.path)]) {
    const at = findLines(now.read(p) ?? "", data.text);
    if (at) return { ok: false, status: "moved", at: { path: p, ...at } };
  }
  return { ok: false, status: here === undefined ? "deleted" : "edited" };
}

/** What was collected from CI runs of one commit of one repository and not rejected, newest first. One entry an artifact, because admission takes a digest once. */
export async function evidenceFor(db, { repository, commit }) {
  const { results } = await db.prepare(`SELECT MIN(e.kind) AS kind, e.artifact_digest AS digest FROM ei_evidence e JOIN ei_provenance p ON p.id = e.provenance_id
    WHERE e.state <> 'rejected' AND p.commit_sha = ? AND lower(p.repository) = lower(?)
    GROUP BY e.artifact_digest ORDER BY MAX(e.staged_at) DESC, e.artifact_digest LIMIT ?`).bind(commit, repository, MAX_EVIDENCE).all();
  if (!results.length) refuse("no-evidence", "no evidence of this commit is on record; collect a CI run of that commit first");
  return results.map((r) => ({ kind: r.kind, digest: `sha256:${r.digest}` }));
}

/** Stores and submits a candidate. Running it again after an interruption finishes the job. */
export async function proposePassage({ ws, k, passage: p, submitter, now }) {
  const answer = async (status, item) => ({ status, item_id: p.item_id, state: item.state, evidence: item.evidence.map((e) => ({ ...e })), heads: await k.keep() });
  const must = (r) => (r.ok ? r : refuse("not-accepted", r.reason));
  // The kind is part of the digest, so the same passage under another kind is refused here too.
  let item = [...(await k.load()).adm.items.values()].find((i) => i.subject.id === p.record_id);
  if (item && (item.digest !== p.digest || item.submitter.id !== submitter)) refuse("already-proposed", "this passage was proposed before, by someone else, or with another kind or content");
  // What was submitted for review keeps the evidence it was submitted with.
  if (item && item.state !== "quarantine") return answer("unchanged", item);
  const evidence = await evidenceFor(ws.db, { repository: p.repository, commit: p.data.commit });
  await storeArtifact({ cas: createCas({ bucket: ws.buckets.evidence, bucketName: "evidence" }), db: ws.db, bytes: p.bytes, mediaType: MEDIA_TYPE, now });
  if (!item) {
    // The same text from another commit or path becomes a question for a reviewer, never a merge.
    must(await k.observe({ kind: "knowledge", agent_id: PROCESSOR, agent_ref: p.record_id, source: { system: SYSTEM, uri: p.uri }, source_revision: p.data.commit, content_digest: p.text_digest, observed_at: new Date(now()).toISOString() }));
    item = must(await k.submit(PROCESSOR, { command: "submit", submission: { contract: ADMISSION_CONTRACT, subject: { kind: p.kind, id: p.record_id, digest: p.digest, data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "processor", id: submitter }, evidence } })).item;
  }
  item = must(await k.submit(PROCESSOR, { command: "promote", item_id: item.item_id, evidence })).item;
  return answer("proposed", item);
}

/** Every proposed passage in the workspace against the repository, or one. The object must still hash to the digest the log names. */
export async function verifyItems({ ws, k, source, item = null }) {
  const cas = createCas({ bucket: ws.buckets.evidence, bucketName: "evidence" });
  const items = [...(await k.load()).adm.items.values()].filter((i) => item === null || i.item_id === item);
  if (item !== null && !items.length) refuse("unknown-item", "the log has no such item");
  const out = [];
  let skipped = 0;
  for (const i of items) {
    let data = null, status = null;
    try {
      const o = await cas.get(i.digest.slice(7));
      if (o) data = JSON.parse(new TextDecoder().decode(o.bytes)).data; else status = "object-missing";
    } catch { status = "object-damaged"; }
    if (!status && item === null && !(isObj(data) && "commit" in data && "path" in data)) { skipped++; continue; }
    const v = status ? { ok: false, status } : verifyPassage(source, data);
    out.push({ item_id: i.item_id, state: i.state, digest: i.digest, ...(isObj(data) && typeof data.path === "string" && isSafePath(data.path) ? { path: data.path, commit: data.commit, line_start: data.line_start, line_end: data.line_end } : {}), ...v });
  }
  return { items: out, not_passages: skipped };
}

const USAGE = "usage: passages.mjs check|propose|verify --repo DIR --trusted-ref REF; check and propose also --repository NAME --commit SHA --path P --lines A-B --kind KIND; check [--workspace DIR]; propose and verify also --workspace DIR --heads DIR; propose --submitter ID [--first-heads]; verify [--item ID]";
const PLACE = ["repository", "commit", "path", "lines", "kind"], STORE = ["workspace", "heads"];
const NEED = { check: PLACE, propose: [...PLACE, ...STORE, "submitter"], verify: STORE };

export async function main(argv, { now = () => Date.now(), env = process.env } = {}) {
  let cmd, o, range;
  try {
    const p = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(["repo", "trusted-ref", ...NEED.propose, "item", "first-heads"].map((n) => [n, { type: n === "first-heads" ? "boolean" : "string" }])) });
    [cmd] = p.positionals; o = p.values;
    if (p.positionals.length !== 1 || !Object.hasOwn(NEED, cmd)) throw new Error("usage");
    const need = ["repo", "trusted-ref", ...NEED[cmd]], may = { check: ["workspace"], propose: ["first-heads"], verify: ["item"] }[cmd];
    if (need.some((n) => !o[n]) || Object.keys(o).some((n) => !need.includes(n) && !may.includes(n))) throw new Error("usage");
    if (cmd !== "verify") { range = /^(\d{1,7})-(\d{1,7})$/.exec(o.lines); if (!range) throw new Error("usage"); }
  } catch { return { code: 2, report: { status: "usage", message: USAGE } }; }
  let ws;
  try {
    const source = openSource({ repo: o.repo, trustedRef: o["trusted-ref"], env });
    let passage = null, shown = null;
    if (cmd !== "verify") {
      passage = await makePassage(source, { repository: o.repository, kind: o.kind, commit: o.commit, path: o.path, line_start: Number(range[1]), line_end: Number(range[2]) });
      const { text, ...cited } = passage.data;
      shown = { record_id: passage.record_id, digest: passage.digest, kind: passage.kind, ...cited, characters: text.length, file_digest: passage.file_digest, injection_suspect: passage.injection_suspect };
    }
    if (o.workspace) ws = openWorkspace(o.workspace, { now });
    if (cmd === "check") return { code: 0, report: { status: "acceptable", item_id: passage.item_id, ...shown, ...(ws ? { evidence: await evidenceFor(ws.db, { repository: passage.repository, commit: passage.data.commit }) } : {}) } };
    const k = await guardedKnowledge({ heads: openHeads(o.heads, { workspace: ws.dir, now }), first: !!o["first-heads"], db: ws.db, environment: "intel-local", now });
    if (cmd === "propose") return { code: 0, report: { ...await proposePassage({ ws, k, passage, submitter: o.submitter, now }), ...shown } };
    const r = await verifyItems({ ws, k, source, item: o.item ?? null }), ok = r.items.every((i) => i.ok);
    return { code: ok ? 0 : 1, report: { status: ok ? "current" : "changed", trusted_commit: source.tip, ...r } };
  } catch (e) {
    return { code: 1, report: { status: "refused", error: e.code || "error", message: e.message } };
  } finally { ws?.close(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, report } = await main(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = code;
}
