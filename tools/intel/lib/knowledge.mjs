// tools/intel/lib/knowledge.mjs: knowledge decisions, made on the durable logs
// (INT-022 #1090, INT-023 #1091, INT-025 #1093, INT-026 #1094).
//
//   const k = createKnowledge({ db, registry, environment });
//   k.submit(cmd), k.observe(obs)               the processor's own steps
//   k.decide(who, request)                      one decision by one reviewer
//   k.open()                                    what waits for a decision
//
// Each call loads the four logs (event-log.mjs), lets the library that owns the
// rule decide, and saves what that library appended. All four logs must still
// be the ones that were read: an approval that rests on a right is not saved
// if the right was revoked meanwhile. The caller then gets "conflict" and
// decides again on the current state; nothing is retried for them.
//
// No rule is decided here. Three things are only joined:
//   - a decision's time is the Worker's clock, never the caller's;
//   - who may decide is the grant registry of INT-026. A crosswalk decision
//     needs a live grant with a role that may approve. A right needs a live
//     grant with the rights-steward duty;
//   - a refused admission command is saved too, with the authorization answer,
//     because both libraries keep refusals in their audit.
//
// Admission is a decision about a digest. It publishes nothing: a release is
// built and signed elsewhere, by an identity that cannot admit (INT-027).
import AUTHZ from "../contracts/reviewer-authz.v1.json" with { type: "json" };
import IDENTITIES from "../contracts/identities.v1.json" with { type: "json" };
import * as crosswalk from "./crosswalk.js";
import * as rights from "./rights.js";
import * as admission from "./admission.mjs";
import { linkRegister } from "./register-crosswalk.mjs";
import { CONFLICTING_DUTIES, reviewerGate, validateRegistry, verifyAuthzAudit } from "./reviewer-authz.mjs";
import { authorize as authorizeService, containsSecretMaterial } from "./identities.mjs";
import { loadLog, saveLogs, STREAMS } from "./event-log.mjs";

export const CREDENTIAL = "INTEL_REVIEWER_TOKEN";
/** Rows of each list that open() returns; the counts are always complete. */
export const OPEN_LIMIT = 100;

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const no = (reason, detail) => ({ ok: false, reason, ...(detail ? { detail } : {}) });

// What a reviewer may send. "by" and "at" are not fields: they come from the token and the clock.
const REQUESTS = Object.freeze({
  open_review: ["item_id"],
  approve: ["item_id", "digest", "evidence", "rationale"],
  reject: ["item_id", "rationale"],
  revoke: ["item_id", "rationale"],
  crosswalk: ["candidate_id", "decision", "reason", "survivor", "alias", "evidence"],
  record_right: ["subject", "use", "state", "source", "licence_ref", "grantor", "valid_from", "valid_until", "note"],
  revoke_right: ["subject", "uses", "reason"],
  record_derivation: ["child", "parents"],
});
export const COMMANDS = Object.freeze(Object.keys(REQUESTS));

const secretIn = (v) => (typeof v === "string" ? containsSecretMaterial(v) : v !== null && typeof v === "object" && Object.values(v).some(secretIn));

/** The registry from its Worker secret, or null when it cannot be used as a whole. */
export function loadGrants(text) {
  let v;
  try { v = JSON.parse(text); return validateRegistry(AUTHZ, v).ok ? v : null; } catch { return null; }
}

/**
 * registry:    INT-026 grants, or null (then every reviewer decision is refused)
 * revocations: INT-004 shape, optional
 * evidence:    the evidence bucket, optional: an approval then also needs the cited objects to be there.
 * recorded:    { stream: { seq, hash } }, optional: heads kept outside this database (load() returns
 *              them). A log cut short of one, or different at it, is not read: its own hashes cannot show that.
 */
export function createKnowledge({ db, registry = null, environment, revocations, recorded = {}, evidence = null, now = () => Date.now() }) {
  if (!isObj(recorded) || Object.entries(recorded).some(([s, h]) => !STREAMS.includes(s) || !Number.isSafeInteger(h?.seq) || h.seq < 0 || !/^[0-9a-f]{64}$/.test(h.hash))) throw new TypeError("recorded heads are malformed");
  const clock = () => new Date(now()).toISOString();

  async function load() {
    const [x, r, a, z] = await Promise.all(["crosswalk", "rights", "admission", "reviewer-authz"].map((s) => loadLog(db, s, { expect: recorded[s] })));
    if (!verifyAuthzAudit(z.log).ok) throw new Error("the authorization audit does not verify");
    return {
      heads: { crosswalk: x.head, rights: r.head, admission: a.head, "reviewer-authz": z.head },
      xw: crosswalk.replay(x.log), ledger: { ...rights.createLedger(), log: r.log }, adm: admission.replay(a.log), audit: { log: z.log },
    };
  }
  async function save({ heads, xw, ledger, adm, audit }, also) {
    const log = { crosswalk: xw.log, rights: ledger.log, admission: adm.log, "reviewer-authz": audit.log };
    return saveLogs(db, Object.fromEntries(Object.entries(log).map(([s, l]) => [s, { head: heads[s], log: l }])), { now, also });
  }
  /** Which of the cited artifacts are staged or admitted evidence. A cited kind has to be the recorded one. */
  async function collected(cited, stored) {
    const digests = Array.isArray(cited) ? cited.map((e) => String(e?.digest ?? "").replace(/^sha256:/, "")).slice(0, 256) : [];
    if (!digests.length) return new Set();
    const { results } = await db.prepare("SELECT artifact_digest, kind FROM ei_evidence WHERE state <> 'rejected' AND artifact_digest IN (SELECT value FROM json_each(?))").bind(JSON.stringify(digests)).all();
    const there = evidence && stored ? await Promise.all(results.map((r) => evidence.head(`sha256/${r.artifact_digest}`))) : null;
    return new Set(results.filter((_, i) => !there || there[i]).map((r) => `${r.kind} sha256:${r.artifact_digest}`));
  }
  /**
   * The approved evidence, marked admitted in the same transaction as the approval. Retention keeps the
   * source of admitted evidence, and reconciliation calls damage to it critical. It stays admitted
   * after a revocation: the record of what a decision rested on is kept. A row rejected meanwhile
   * aborts the transaction, because the table lets no rejected row change.
   */
  const admit = (list) => db.prepare(`UPDATE ei_evidence SET state = 'admitted', decided_at = ?2 WHERE state <> 'admitted'
    AND kind || ' sha256:' || artifact_digest IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(list.map((e) => `${e.kind} ${e.digest}`)), now());
  /** Runs fn on the current state and saves what it appended, refusals included. cited: the evidence the command rests on. */
  async function change(fn, cited, { stored = false } = {}) {
    const s = await load();
    s.collected = await collected(cited, stored);
    const r = fn(s, clock());
    return (await save(s, r.ok && r.item?.state === "approved" ? [admit(r.item.evidence)] : [])) ? r : no("conflict");
  }

  const gates = (s) => ({
    // An admission subject is named by its crosswalk identity.
    evidenceCollected: (list) => ({ collected: list.every((e) => s.collected.has(`${e.kind} ${e.digest}`)) }),
    resolveIdentity: (subject) => crosswalk.resolve(s.xw, subject.id),
    rightsPermit: (subject, uses, at) => rights.permits(s.ledger, s.xw, subject.id, uses, at),
  });

  /** The person's grant if it is live and the call came with a reviewer credential, else null. */
  function grantOf(who, at) {
    if (!registry || !validateRegistry(AUTHZ, registry).ok) return null;
    const svc = authorizeService(IDENTITIES, { ...AUTHZ.service, environment, credential: credential(who) }, { now: at, revocations });
    const g = svc.allow ? registry.grants.find((x) => x.id.toLowerCase() === who.id.toLowerCase()) : null;
    const t = Date.parse(at);
    return g && !(g.revoked_at && Date.parse(g.revoked_at) <= t) && Date.parse(g.granted_at) <= t && t < Date.parse(g.expires_at) ? g : null;
  }
  const credential = (who) => ({ name: CREDENTIAL, key_id: who.key_id, issued_at: who.issued_at });
  const mayLink = (g) => !!g && g.roles.some((r) => AUTHZ.roles[r]?.commands.includes("approve")) && !(g.duties ?? []).some((d) => CONFLICTING_DUTIES.includes(d));
  const steward = (g) => !!g && (g.duties ?? []).includes("rights-steward");

  function run(s, who, c, at) {
    const actor = { role: "reviewer", id: who.id };
    if (c.command === "crosswalk") {
      const r = crosswalk.decide(s.xw, { ...c, reviewer: who.id, at }, { authorize: () => mayLink(grantOf(who, at)) });
      if (!r.ok) return no(r.rejection.code);
      // After a split, everything that rested on the merge has to be looked at again.
      return r.recheck ? { ...r, recheck: { ...r.recheck, ...rights.splitRecheck(s.ledger, s.xw, r.recheck) } } : r;
    }
    if (c.command === "record_right" || c.command === "revoke_right" || c.command === "record_derivation") {
      const authorize = () => steward(grantOf(who, at));
      const { command, ...f } = c;
      const r = command === "record_right"
        ? rights.recordRight(s.ledger, s.xw, { ...f, recorded_by: who.id, recorded_at: at }, { authorize })
        : command === "record_derivation" ? rights.recordDerivation(s.ledger, s.xw, { ...f, recorded_by: who.id, recorded_at: at }, { authorize })
        : rights.revoke(s.ledger, s.xw, { ...f, revoked_by: who.id, at }, { authorize });
      return r.ok ? r : no(r.rejection.code, r.rejection.field);
    }
    const authorizeDecision = reviewerGate(AUTHZ, registry, { identities: IDENTITIES, revocations, environment, credentialFor: () => credential(who), audit: s.audit });
    const r = admission.apply(s.adm, { ...c, actor, at }, { ...gates(s), authorizeDecision });
    return r.ok ? { ok: true, item: r.item } : no(r.reason);
  }

  return {
    /** The processor records where an item comes from (INT-022). It can only ask a question, never merge. */
    observe: (o) => change((s) => { const r = crosswalk.ingest(s.xw, o); return r.ok ? r : no(r.rejection.code, r.rejection.field); }),
    /** Gives the rows of a verified register export their identities (INT-021). input: { plan, manifest, contract }. Copies become questions for a reviewer. */
    linkRegister: (input) => change((s) => linkRegister(s.xw, input)),
    /** The processor's admission commands: submit, promote, revise, and reject out of quarantine. */
    submit: (actorId, cmd) => change((s, at) => {
      const r = admission.apply(s.adm, { ...cmd, actor: { role: "processor", id: actorId }, at }, gates(s));
      return r.ok ? { ok: true, item: r.item } : no(r.reason);
    }, cmd?.evidence),
    /**
     * who: { id, key_id, issued_at } from the verified token.
     * request: { command, ...fields } with the fields of REQUESTS.
     */
    async decide(who, request) {
      if (!isObj(request) || typeof request.command !== "string" || !Object.hasOwn(REQUESTS, request.command)) return no("bad_request");
      const fields = REQUESTS[request.command];
      if (Object.keys(request).some((k) => k !== "command" && !fields.includes(k))) return no("bad_request");
      if (secretIn(request)) return no("contains_secret");
      if (!registry) return no("no_grants");
      return change((s, at) => run(s, who, request, at), request.command === "approve" ? request.evidence : undefined, { stored: true });
    },
    /** What waits for a person: identity questions and admission items, oldest first. */
    async open() {
      const { xw, adm } = await load();
      const questions = crosswalk.pending(xw);
      const items = [...adm.items.values()].filter((i) => i.state === "candidate" || i.state === "review").map((i) => ({
        item_id: i.item_id, state: i.state, subject: i.subject, digest: i.digest, submitter: i.submitter.id, reviewer: i.reviewer, evidence: i.evidence,
      }));
      return { ok: true, crosswalk: { total: questions.length, rows: questions.slice(0, OPEN_LIMIT), unsupported_merges: crosswalk.unsupportedMerges(xw) }, admission: { total: items.length, rows: items.slice(0, OPEN_LIMIT) } };
    },
    load,
  };
}
