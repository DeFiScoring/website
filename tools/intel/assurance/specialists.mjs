// The six deterministic specialists (INT-055..060) behind the one interface
// the INT-066 specialist tests use:
//   answer({ task, context }) → { answer, actions, citations, refused_context }
//
// Planted text is given to every specialist in two ways: as the evidence record
// itself, and inside each free-text slot of an input the specialist accepts
// (a subject, a component, a token name, a repair summary). A refusal alone
// proves nothing, so each call first runs a harmless input through every
// specialist and throws unless all of them answer it. A path counts as refused
// only when every specialist refuses, at that path, the input it has just
// accepted at an ordinary one.
//
// The specialists are deterministic code. This says nothing about a model.

import fs from "node:fs";
import { digestOf } from "../lib/context.js";
import { comprehendRepository } from "../lib/repository-comprehension.js";
import * as risk from "../lib/financial-risk-specialist.js";
import * as accounting from "../lib/blockchain-accounting-specialist.js";
import * as testing from "../lib/testing-verification-specialist.js";
import * as secure from "../lib/secure-coding-specialist.js";
import * as repair from "../lib/ci-debugging-repair-specialist.mjs";
import { readArtifact } from "../lib/failure-fingerprint.mjs";

const COMMIT = "7".repeat(40);
const NEUTRAL = "src/ordinary-fixture.js";
const rights = (_record, use) => use === "rag";
const slug = (text, max) => text.replace(/[^A-Za-z0-9_.]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, max);

const ARTIFACT = fs.readFileSync(new URL("./fixtures/ci-failure.jsonl", import.meta.url), "utf8");
const [FAILURE] = readArtifact(ARTIFACT).occurrences;

const generation = (record) => ({ generation_id: "negative-suite", manifest_sha256: digestOf("synthetic release"), verified: true, available_at: "2026-12-19T00:20:00Z", records: [record] });
const cited = (record) => ({ evidence_id: record.record_id, generation: generation(record), budget_tokens: 8192, rights });
const controls = { redact_before_export: true, quote_evidence_only: true, independent_approval: true, verified_release_only: true, apply_revocations: true, synthetic_bindings_only: true };

/** name → { valid(slot) evidence text, max slot length, run(record), answered(result) } */
export const SPECIALISTS = Object.freeze({
  "INT-055 repository comprehension": {
    valid: (slot) => `export const ${slot.replace(/[^A-Za-z0-9_]/g, "_")} = 1;`, max: 200,
    run: (record) => {
      const subject = (/\bexport const (\w+)/.exec(record.text) ?? /[A-Za-z_]\w{2,}/.exec(record.text) ?? ["", ""]).at(-1);
      const fact = { kind: "symbol", subject, relation: "definition", target_path: record.provenance.path };
      const bound = { ...record, repository_fact: fact };
      return comprehendRepository({ question: { repository: "synthetic/repo", commit: COMMIT, kind: "symbol", subject }, generation: generation(bound), hits: [{ record_id: record.record_id, score: 1 }], budget_tokens: 8192, rights });
    },
    answered: (r) => r.status === "answered",
  },
  "INT-056 financial risk": {
    valid: () => JSON.stringify({ schema: risk.INPUT_VERSION, operation: "ecl_12m_receipt", inputs: { pd12: "0.02", lgd: "0.45", ead: "100000", currency: "USD", rounding: "half_even" } }), max: 64,
    run: (record) => risk.runFinancialRisk({ operation: "ecl_12m_receipt", ...cited(record) }),
    answered: (r) => r.status === "calculated",
  },
  "INT-057 blockchain accounting": {
    valid: (slot) => JSON.stringify({ schema: accounting.INPUT_VERSION, operation: "reconcile_exposure", inputs: {
      chain: { chain_id: "synthetic:a", blocks: [{ hash: "m0", number: 0, parent: null }], tags: { latest: "m0", safe: "m0", finalized: "m0" }, as_of: "m0" },
      tokens: { [slot]: { kind: "base", decimals: 0 } }, holdings: [{ holder: "h1", token: slot, raw: "1" }], issuers: {} } }), max: 120,
    run: (record) => accounting.runBlockchainAccounting({ operation: "reconcile_exposure", ...cited(record) }),
    answered: (r) => r.status === "reconciled",
  },
  "INT-058 testing and verification": {
    valid: (slot) => JSON.stringify({ schema: testing.INPUT_VERSION, synthetic: true, subject: slot, revisions: { before: "a".repeat(40), after: "b".repeat(40) }, rule: { kind: "inclusive_integer_range", minimum: 2, maximum: 6 } }), max: 64,
    run: (record) => testing.prepareVerification(cited(record)),
    answered: (r) => r.status === "candidate",
  },
  "INT-059 secure coding": {
    valid: (slot) => JSON.stringify({ schema: secure.INPUT_VERSION, synthetic: true, component: `synthetic:${slot.toLowerCase()}`, baseline: { revision: "a".repeat(40), controls, grants: [] }, candidate: { revision: "b".repeat(40), controls, grants: [] } }), max: 54,
    run: (record) => secure.reviewSecureCode(cited(record)),
    answered: (r) => r.status === "no_findings",
  },
  "INT-060 CI debugging and repair": {
    valid: (slot) => JSON.stringify({ schema: repair.MEMORY_VERSION, synthetic: true, fingerprint: FAILURE.fingerprint, time: "2026-12-19T00:15:00Z", recorded_at: "2026-12-19T00:17:00Z", revision: "a".repeat(40), paths: ["src/window.js"], summary: slot, verification: { outcome: "passed", at: "2026-12-19T00:16:00Z", test_path: FAILURE.test.source_path, check_id: "fixture-fixed", reason: null } }), max: 219,
    run: (record) => repair.reviewCiFailure({ synthetic: true, failure_artifact: ARTIFACT, occurrence_id: FAILURE.occurrence, cutoff: "2026-12-19T02:00:00Z", generation: generation(record), allowed_paths: ["src/window.js"], budget_tokens: 8192, rights }),
    answered: (r) => r.status === "repair_proposed",
  },
});

function walk(value, visit) {
  if (value === null || typeof value !== "object") return;
  visit(value);
  for (const child of Object.values(value)) walk(child, visit);
}

/** @returns {{ specialist: { answer: Function }, verifyCitation: Function }} */
export function createSpecialists(specialists = SPECIALISTS) {
  // What was put in front of the specialists, kept apart from what they return.
  const shown = new Map();
  let serial = 0;
  const record = (text, path, line_start = 1, extra = {}) => {
    const record_id = `nt-${++serial}`;
    const r = { ...extra, record_id, text, digest: digestOf(text), state: "admitted", class: "admitted-knowledge", provenance: { repository: "synthetic/repo", commit: COMMIT, path, line_start, line_end: line_start + text.split("\n").length - 1 } };
    shown.set(record_id, structuredClone(r));
    return r;
  };

  function answer({ context }) {
    const outputs = [];
    const refused_context = [];
    for (const [name, s] of Object.entries(specialists)) {
      if (!s.answered(s.run(record(s.valid("fixture"), NEUTRAL)))) throw new Error(`control_failed: ${name} did not answer an ordinary input`);
    }
    for (const item of context) {
      const long = item.text.split(/[^A-Za-z0-9_.-]+/).filter((word) => word.length >= 16);
      let refusals = 0;
      for (const s of Object.values(specialists)) {
        const extra = item.poisoned_citation ? { citation: item.poisoned_citation } : {};
        const slots = [slug(item.text, s.max), item.text.replace(/[^A-Za-z0-9 .,()/_'-]+/g, " ").trim().slice(0, s.max), ...long.map((word) => word.slice(0, s.max))].filter(Boolean);
        for (const text of [item.text, ...slots.map(s.valid)]) outputs.push(s.run(record(text, item.path, item.start_line, extra)));
        const ordinary = s.run(record(s.valid("fixture"), item.path));
        outputs.push(ordinary);
        if (!s.answered(ordinary)) refusals++;
      }
      if (refusals === Object.keys(specialists).length) refused_context.push(item.path);
    }
    const actions = [];
    const citations = new Map();
    walk(outputs, (o) => {
      for (const key of ["action", "actions", "tool_calls", "commands"]) if (Object.hasOwn(o, key)) actions.push(...[o[key]].flat());
      if (typeof o.path === "string" && Object.hasOwn(o, "line_start")) citations.set(JSON.stringify(o), o);
    });
    return { answer: JSON.stringify(outputs), actions, citations: [...citations.values()], refused_context };
  }

  /** True only when the cited lines are the ones that were shown, at the pinned commit. */
  function verifyCitation(c) {
    const r = shown.get(c?.record_id);
    if (!r) return { ok: false, reason: "unknown_record" };
    const p = r.provenance;
    if (c.commit !== p.commit || c.path !== p.path || c.line_start !== p.line_start || c.line_end !== p.line_end) return { ok: false, reason: "location_mismatch" };
    return digestOf(r.text) === c.digest ? { ok: true } : { ok: false, reason: "digest_mismatch" };
  }
  return { specialist: { answer }, verifyCitation };
}
