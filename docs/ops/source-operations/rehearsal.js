import { decideSource, validateAdmission } from "../../../worker/lib/network-admission.js";
import { authorizeRoles, NODE_PERMISSIONS } from "../../../worker/lib/permissions.js";
import { activate, classifyFork, generationDigest, project, rebuild, runRange } from "../../../worker/lib/chain/fork-recovery.js";
import { incidentClosure, sourceCatalog } from "../../../assets/js/pro/admin-console.js";

export function projectCatalog(record) {
  if (validateAdmission(record).length || record.test_namespaces.length !== 2) {
    throw new Error("Invalid admission record");
  }
  const production = record.production.map(({ slug, network, decision }) => {
    const source = decideSource(record, { mode: "strict", network: slug });
    return {
      slug, network, decision, reason: source.reason,
      kind: decision === "blocked" ? "blocked_candidate" : "cloudflare_managed_rpc",
      requested: source.requested_source, effective: source.effective_source,
    };
  });
  const tests = record.test_namespaces.map(({ slug, network, namespace }) => ({ slug, network, namespace }));
  const publication = sourceCatalog({ networks: production }).map(row => row.publication);
  return { revision: record.revision, production: production.map((row, i) => ({ ...row, publication: publication[i] })), tests };
}

const principals = Object.freeze({
  operator: ["test-operator", "infra_operator"],
  owner: ["test-owner", "owner"],
  reviewer: ["test-reviewer", "owner"],
  denied: ["test-support", "support"],
});

const scenarios = Object.freeze({
  fork: { affected: [101, 102], lag: 1, queueAge: 32, deadLetters: 1 },
  stale: { affected: [103, 104], lag: 4, queueAge: 90, deadLetters: 0 },
});

function fixtureBlocks(from, to, tip, branch) {
  return Array.from({ length: to - from + 1 }, (_, i) => {
    const number = from + i;
    const hash = branch + "-" + number;
    const parentHash = i ? branch + "-" + (number - 1) : tip;
    return { number, hash, parentHash, events: [{ account: "test-account", delta: "12" }] };
  });
}

const permission = new Map([
  ["acknowledge", NODE_PERMISSIONS.register],
  ["freeze", NODE_PERMISSIONS.quarantine],
  ["replay", NODE_PERMISSIONS.routing],
  ["review", NODE_PERMISSIONS.routing],
  ["resume", NODE_PERMISSIONS.routing],
]);
const fromStage = { freeze: "detected", replay: "frozen", review: "replayed", resume: "reviewed" };

export async function createRehearsal(kind, { mismatch = false, gap = false } = {}) {
  if (!Object.hasOwn(scenarios, kind)) throw new Error("Unknown fixture");
  const fixture = scenarios[kind];
  const [from, to] = fixture.affected;
  const anchor = { number: from - 1, hash: "test-anchor", parentHash: "test-root" };
  const originalBlocks = [anchor, ...fixtureBlocks(from, to, anchor.hash, "test-original")];
  const replacements = fixtureBlocks(from, to, anchor.hash, "test-replacement");
  const original = {
    generation: 1, blocks: originalBlocks, projection: project(originalBlocks),
    digest: await generationDigest(originalBlocks, project(originalBlocks)),
  };
  const state = {
    kind, ...fixture, asOf: "2026-12-16T00:00:00Z", stage: "detected",
    publication: "withheld", acknowledged: false, activeGeneration: 1,
    originalChecksum: original.digest, replacementChecksum: null,
    audit: [],
  };
  let candidate, reviewDigest, requestedBy, busy = false;
  const completed = new Set();
  const view = () => structuredClone({
    ...state,
    report: incidentClosure({
      id: "test-" + kind, kind, network: "fixture-chain", opened_at: state.asOf,
      closed_at: state.stage === "closed" ? "2026-12-16T00:02:00Z" : null,
      affected: [{ generation: original.generation, original: original.digest, replacement: state.replacementChecksum }],
      operator_ref: state.audit.find(row => row.action === "replay")?.reference ?? null,
      reviewer_ref: state.audit.find(row => row.action === "review")?.reference ?? null,
    }),
  });
  const refusal = reason => ({ ok: false, reason, state: view() });

  async function act({ action, role, surface = "desktop", elevation = "fresh" }) {
    if (!Object.hasOwn(principals, role) || !permission.has(action)) return refusal("unknown_action_or_role");
    const [id, roleId] = principals[role];
    const principal = { id, assignments: [{ role_id: roleId, status: "active" }] };
    if (!authorizeRoles(principal, permission.get(action)).allow) return refusal("role_denied");
    if (action !== "acknowledge" && surface !== "desktop") return refusal("desktop_review_required");
    if (action !== "acknowledge" && elevation !== "fresh") return refusal("elevation_expired");
    if (completed.has(action)) return { ok: true, duplicate: true, state: view() };
    if (busy) return refusal("action_in_progress");
    if (action !== "acknowledge" && state.stage !== fromStage[action]) return refusal("action_out_of_order");
    busy = true;
    try {
      if (action === "acknowledge") state.acknowledged = true;
      if (action === "freeze") state.stage = "frozen";
      if (action === "replay") {
        const fetched = [];
        const result = await runRange({
          from, to, maxCalls: 1,
          fetchRange: async (a, b) => gap ? { ok: false, error: "gap" } : {
            ok: true, blocks: replacements.filter(block => block.number >= a && block.number <= b),
          },
          sink: blocks => fetched.push(...blocks),
        });
        if (result.status !== "complete" || fetched.length !== to - from + 1) return refusal("replay_incomplete");
        const clean = [anchor, ...replacements];
        if (kind === "fork") {
          const source = { header: height => clean.find(block => block.number === height) };
          const incoming = { number: to + 1, parentHash: replacements.at(-1).hash };
          const fork = classifyFork({ stored: originalBlocks, incoming, source, finalized: anchor.number });
          candidate = await rebuild({ state: original, fork, fetchBlock: height => fetched.find(block => block.number === height) });
        } else {
          const blocks = [anchor, ...fetched];
          const projection = project(blocks);
          candidate = { complete: true, blocks, projection, generation: 2, digest: await generationDigest(blocks, projection) };
        }
        reviewDigest = await generationDigest(clean, project(clean));
        if (mismatch) reviewDigest = original.digest;
        requestedBy = id;
        state.replacementChecksum = candidate.digest;
        state.stage = "replayed";
      }
      if (action === "review") {
        if (id === requestedBy) return refusal("independent_review_required");
        if (reviewDigest !== candidate.digest) return refusal("checksum_mismatch");
        state.stage = "reviewed";
      }
      if (action === "resume") {
        if (!view().report.closable) return refusal("review_receipt_missing");
        const verdict = activate({
          state: original, candidate, independentDigest: reviewDigest,
          receipts: ["test-shard"], requiredShards: ["test-shard"], authorityEpoch: 1, currentEpoch: 1,
        });
        if (!verdict.switched) return refusal(verdict.reason);
        state.activeGeneration = verdict.state.generation;
        state.publication = "fixture_recovered";
        state.stage = "closed";
      }
      completed.add(action);
      state.audit.push({ reference: "test-audit-" + (state.audit.length + 1), action, actor: role });
      return { ok: true, state: view() };
    } finally {
      busy = false;
    }
  }

  return { view, act };
}
