// Test support: a local intel workspace with a throw-away git repository,
// synthetic people and throw-away keys, driven through the real commands
// (tools/intel/local). Nothing here is a stand-in for a library.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { stageEvidence } from "./intel-evidence.mjs";
import { loadGrants } from "../../tools/intel/lib/knowledge.mjs";
import { guardedKnowledge, openHeads } from "../../tools/intel/local/heads.mjs";
import { main as passages } from "../../tools/intel/local/passages.mjs";
import { main as release } from "../../tools/intel/local/release.mjs";
import { main as sync } from "../../tools/intel/local/sync.mjs";
import { openWorkspace } from "../../tools/intel/local/workspace.mjs";

export const T0 = Date.parse("2026-12-20T00:00:00Z"), HOUR = 3600_000, DAY = 24 * HOUR;
export const CHANNEL = "intel-knowledge", KEY_ID = "release-syn-1", REF = "refs/heads/main", REPOSITORY = "synthetic/repo";
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "intel-local-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
let n = 0;
export const dir = (name) => path.join(TMP, `${++n}-${name}`);

export function reporter() {
  let pass = 0, fail = 0;
  return {
    check(name, ok, d) { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(d ?? null)?.slice(0, 900)}`); },
    done() { console.log(`\n${pass}/${pass + fail} passed`); process.exitCode = fail ? 1 : 0; },
  };
}

export const RATES = ["// Weighted average of two rates.", "export function blend(a, b, w) {", "  const rest = 1 - w;", "  return a * w + b * rest;", "}", "", "export const zero = 0;", ""].join("\n");

export function makeRepo(files = { "src/rates.js": RATES }) {
  const repo = dir("repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=syn", "-c", "user.email=syn@example.com", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", "-c", "core.hooksPath=/dev/null", ...a], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  const write = (p, text) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), text); };
  const commit = (changes = {}) => {
    for (const [p, t] of Object.entries(changes)) t === null ? fs.rmSync(path.join(repo, p)) : write(p, t);
    git("add", "-A", "-f"); git("commit", "-q", "--allow-empty", "-m", "synthetic");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  return { repo, git, write, commit, first: commit(files) };
}

/** The people: a submitter who could also review, a reviewer, a steward, a revoker and a release signer. */
export const GRANTS = (() => {
  const g = (id, roles, duties) => ({ id, roles, ...(duties ? { duties } : {}), granted_by: "owner-designate", granted_at: iso(T0 - DAY), expires_at: iso(T0 + 60 * DAY) });
  return { version: 1, grants: [g("author-1", ["engineering-reviewer"]), g("eng-1", ["engineering-reviewer"]), g("steward-1", [], ["rights-steward"]), g("rev-1", ["revocation-reviewer"]), g("signer-1", [], ["release-signer"])] };
})();

/** collected: whether a CI run of the first commit is on record already. */
export async function makeSystem({ files, collected = true } = {}) {
  const r = makeRepo(files), clock = { t: T0 };
  const now = () => clock.t, tick = (ms = 60_000) => { clock.t += ms; };
  const at = { workspace: dir("w"), heads: dir("h"), state: dir("s"), keys: dir("k") };
  openWorkspace(at.workspace, { create: true, now }).close();
  fs.mkdirSync(at.keys);
  const keyring = path.join(at.keys, "keyring.json"), key = path.join(at.keys, "release.key"), grants = path.join(at.keys, "grants.json");
  fs.writeFileSync(grants, JSON.stringify(GRANTS));
  await release(["keygen", "--key-out", key, "--keyring", keyring, "--key-id", KEY_ID, "--valid-days", "90"], { now });

  const run = (fn) => async (argv, deps = {}) => { tick(); return fn(argv, { now, env: {}, ...deps }); };
  const store = ["--workspace", at.workspace, "--heads", at.heads], source = ["--repo", r.repo, "--trusted-ref", REF];
  const place = [...store, "--state", at.state, "--keyring", keyring, "--channel", CHANNEL];
  const signer = ["--key-id", KEY_ID, "--key-file", key, "--by", "signer-1", "--grants", grants, "--notice-hours", "48"];
  const cite = (p, lines, commit = r.first, kind = "repair-pattern") => ["--repository", REPOSITORY, "--commit", commit, "--path", p, "--lines", lines, "--kind", kind];
  const released = () => { const f = path.join(at.state, `${CHANNEL}.json`); return fs.existsSync(f) && JSON.parse(fs.readFileSync(f, "utf8")).release !== null; };
  let runs = 0;
  const sys = {
    ...r, at, clock, now, tick, keyring, key, grants, store, source, place, signer, cite,
    passages: run(passages), release: run(release), sync: run(sync),
    /** Puts one synthetic CI artifact on record, as the intake would, and returns its citation. */
    collect(options = {}) {
      const run = ++runs, e = { kind: "ci-artifact", digest: "sha256:" + createHash("sha256").update(`run ${run}`).digest("hex") };
      const d = new DatabaseSync(path.join(at.workspace, "intel.sqlite"));
      try { stageEvidence(d, e, { n: run, commit: r.first, repository: REPOSITORY, at: run, ...options }); } finally { d.close(); }
      return e;
    },
    check: (...a) => sys.passages(["check", ...source, ...cite(...a)]),
    propose: (...a) => sys.passages(["propose", ...source, ...cite(...a), ...store, "--submitter", "author-1"]),
    /** The first release says that it is one. */
    publish: (extra = [], deps) => sys.release(["publish", ...place, ...signer, "--valid-days", "10", ...(released() ? [] : ["--first"]), ...extra], deps),
    withdraw: (extra, deps) => sys.release(["withdraw", ...place, ...signer, ...extra], deps),
    notice: (extra = [], deps) => sys.release(["notice", ...place, ...signer, ...extra], deps),
    /** fn(k, ws) on the guarded store, with the reviewers' registry; records the heads after. */
    async knowledge(fn) {
      tick();
      const ws = openWorkspace(at.workspace, { now });
      try {
        const k = await guardedKnowledge({ heads: openHeads(at.heads, { workspace: at.workspace, now }), db: ws.db, environment: "intel-local", registry: loadGrants(JSON.stringify(GRANTS)), now });
        const out = await fn(k, ws);
        await k.keep();
        return out;
      } finally { ws.close(); }
    },
    decide: (id, request) => sys.knowledge((k) => k.decide({ id, key_id: `key-${id}`, issued_at: iso(T0 - DAY) }, request)),
    async license(subject, uses = ["storage", "indexing", "rag"]) {
      for (const use of uses) { const x = await sys.decide("steward-1", { command: "record_right", subject, use, state: "granted", source: "internal_authored", licence_ref: "INTERNAL-SYN-1", grantor: "synthetic-owner", valid_from: iso(T0 - DAY) }); if (!x.ok) throw new Error(x.reason); }
    },
    approve: (p, by = "eng-1", over = {}) => sys.decide(by, { command: "approve", item_id: p.item_id, digest: p.digest, evidence: p.evidence, rationale: "Read at the cited commit.", ...over }),
    /** Proposed, licensed, reviewed and approved by three different people. */
    async admit(...a) {
      const p = await sys.propose(...a);
      if (p.code) throw new Error(JSON.stringify(p.report));
      await sys.license(p.report.record_id);
      for (const x of [await sys.decide("eng-1", { command: "open_review", item_id: p.report.item_id }), await sys.approve(p.report)]) if (!x.ok) throw new Error(x.reason);
      return p.report;
    },
    /** One client directory. */
    client(root = dir("c")) {
      const base = ["--root", root, "--keyring", keyring, "--channel", CHANNEL], from = ["--workspace", at.workspace];
      return {
        root, base,
        sync: (deps) => sys.sync(["sync", ...base, ...from], deps), status: () => sys.sync(["status", ...base]), verify: () => sys.sync(["verify", ...base]),
        recover: () => sys.sync(["recover", ...base]), rollback: (to, deps) => sys.sync(["rollback", ...base, ...from, "--to", String(to)], deps),
        async context(query, extra = [], budget = 2000) {
          const out = dir("context.txt"), c = await sys.sync(["context", ...base, "--query", query, "--budget", String(budget), "--out", out, ...extra]);
          return { ...c, text: fs.existsSync(out) ? fs.readFileSync(out, "utf8") : null, file: out };
        },
      };
    },
    /** Changes a stored file the way only its owner can: with the guards taken away. */
    tamper(file, sql, ...args) {
      const d = new DatabaseSync(path.join(at.workspace, file));
      d.exec("PRAGMA foreign_keys = OFF");
      for (const t of d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) d.exec(`DROP TRIGGER ${t.name}`);
      try { return d.prepare(sql).run(...args).changes; } finally { d.close(); }
    },
  };
  if (collected) sys.collect();
  return sys;
}
