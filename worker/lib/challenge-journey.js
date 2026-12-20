// worker/lib/challenge-journey.js
// ----------------------------------------------------------------------------
// Private challenge, blind review and corrected-report journey (#752,
// evidence G9). Contract: docs/data-contracts/challenge-journey.md.
//
// This is the handoff between three roles, on top of #750's case machinery
// (worker/lib/correction-cases.js), which it reuses without changing:
//
//   recipient  challenges one figure (or one wallet association) in a dated
//              Pro or advisor artifact, and follows a private case status
//   reviewer   discloses conflicts or recuses, then seals a judgment without
//              seeing a colleague's provisional answer (ReviewPanel)
//   approver   compares only after both are sealed, and publishes, withholds
//              or supersedes this exact version (buildNotice)
//
// One status function (versionStatus) feeds report history, the accessible
// HTML page and print, so all three show the same status for a version.
//
// Revocation and restore: #751 owns the guarantee that a revoked wallet link
// or a restricted report stays blocked after replay and restore. Until then
// this module takes access as a synthetic input (grants with revoked_at and
// restricted) and only proves the journey honours it.
//
// Pure: no D1, KV, fetch or clock. Times are passed in. Fixture-only.
// ----------------------------------------------------------------------------

import { sha256 } from '@noble/hashes/sha2.js';
import { CaseFile, ReviewPanel, buildNotice, classify, NOTICE_STATES } from './correction-cases.js';

export const CHALLENGE_CONTRACT_VERSION = '1.0.0';

/** What the recipient can see. Internal states map onto these; nothing else leaks. */
export const RECIPIENT_STATES = Object.freeze([
  'received', 'awaiting_assignment', 'in_review', 'insufficient_evidence', 'no_judgment',
  'disputed', 'publication_pending', 'corrected', 'new_event', 'upheld', 'withdrawn',
]);

/** Plain-language labels. Text always sits beside any colour or icon. */
export const STATUS_TEXT = Object.freeze({
  received: 'Received. Your challenge is recorded against this version.',
  awaiting_assignment: 'Waiting for an independent reviewer.',
  in_review: 'In independent review.',
  insufficient_evidence: 'Reviewed: insufficient evidence to decide. The figure stands as published.',
  no_judgment: 'Reviewed: no judgment was reached. A further review is pending.',
  disputed: 'Disputed: reviewers disagree. The result is withheld until a separate approver decides.',
  publication_pending: 'Decided. The corrected version is awaiting publication.',
  corrected: 'Corrected. A replacement version has been published.',
  new_event: 'Not a correction. The figure changed because of a later event; this version remains valid for its time.',
  upheld: 'Reviewed: the figure is correct as published.',
  withdrawn: 'Withdrawn. This version is no longer supported.',
  restricted: 'Status unavailable for this account.',
  current: 'Current. No correction affects this version.',
});

const OFFLINE_NOTE = 'Copies you downloaded earlier are not changed or deleted. This notice states what changed in them.';

/* ---------- journey ---------- */

/**
 * artifacts: [{ version, artifact_id, book_id, kind: 'pro'|'advisor', dated, available,
 *               statements: [{ id, label, value, effective_at, inputs }],
 *               wallet_associations: [{ id, label }] }]
 * grants:    [{ viewer, book_id, versions: [version], revoked_at?, restricted? }]
 * staff:     { reviewers: [id], approver: id }
 */
export function createJourney({ artifacts, grants, staff }) {
  const byVersion = new Map();
  for (const a of artifacts) byVersion.set(a.version, { ...structuredClone(a), replaces: a.replaces ?? null, replaced_by: a.replaced_by ?? null, status: a.status ?? 'current' });
  return { artifacts: byVersion, grants: grants.map((g) => ({ ...g })), staff: { ...staff }, cases: new Map(), dedupe: new Map(), notices: new Map(), log: [] };
}

function grantFor(j, viewer, version, at) {
  const a = j.artifacts.get(version);
  if (!a) return { ok: false, reason: 'version_unknown' };
  const g = j.grants.find((x) => x.viewer === viewer && x.book_id === a.book_id);
  if (!g) return { ok: false, reason: 'not_permitted' };
  if (g.revoked_at && Date.parse(g.revoked_at) <= Date.parse(at)) return { ok: false, reason: 'access_revoked' };
  if (g.restricted) return { ok: false, reason: 'access_restricted' };
  if (!g.versions.includes(version)) return { ok: false, reason: 'version_not_permitted' };
  return { ok: true, grant: g, artifact: a };
}

/**
 * Challenge one figure or one wallet association in one dated version.
 * link: { expires_at } from the report copy the recipient is reading.
 * A second submission of the same target by the same viewer returns the same case.
 */
export function submitChallenge(j, { viewer, version, target, link, reason, at }) {
  if (link && link.expires_at && Date.parse(link.expires_at) <= Date.parse(at)) return { ok: false, reason: 'link_expired' };
  const access = grantFor(j, viewer, version, at);
  if (!access.ok) return access;
  const a = access.artifact;
  if (!['pro', 'advisor'].includes(a.kind) || !a.dated) return { ok: false, reason: 'artifact_not_challengeable' };
  if (!target || !['statement', 'wallet_association'].includes(target.kind)) return { ok: false, reason: 'target_required' };
  const pool = target.kind === 'statement' ? a.statements : (a.wallet_associations || []);
  const item = pool.find((s) => s.id === target.id);
  if (!item) return { ok: false, reason: 'target_not_in_version' };
  const key = digest({ viewer, version, kind: target.kind, id: target.id });
  if (j.dedupe.has(key)) return { ok: true, duplicate: true, case_id: j.dedupe.get(key) };
  const case_id = 'ch_' + key.slice(7, 19);
  const file = new CaseFile({
    case_id, statement_id: `${version}#${target.id}`, observed_at: item.effective_at || a.dated, discovered_at: at,
    source: 'recipient_challenge', method: a.method || 'published', artifact_digest: digest(a), descendants: [],
    final_authority: j.staff.approver,
  });
  const c = { case_id, viewer, version, target: { ...target }, label: item.label, reason: reason || '', opened_at: at,
    file, panel: null, state: 'received', outcome: null, replacement: null, internal_notes: [], recusals: [] };
  j.cases.set(case_id, c);
  j.dedupe.set(key, case_id);
  return { ok: true, duplicate: false, case_id };
}

/* ---------- reviewer side ---------- */

/** Assign two reviewers. Declared conflicts recuse at once and the case waits for assignment. */
export function assign(j, case_id, { reviewers, conflicts = [], evidence_digest, at }) {
  const c = j.cases.get(case_id);
  if (!c) return { ok: false, reason: 'unknown_case' };
  if (j.notices.has(case_id)) return { ok: false, reason: 'already_published' };
  c.panel = new ReviewPanel({ case_id, evidence_digest, artifact_digest: c.file.opened.artifact_digest, reviewers, conflicts });
  c.file.append('assigned', { reviewers: [...reviewers].sort(), recused: c.panel.recused }, at);
  c.recusals.push(...c.panel.recused);
  c.state = c.panel.reviewers.length >= 2 ? 'in_review' : 'awaiting_assignment';
  return { ok: true, state: c.state, recused: c.panel.recused };
}

/** A reviewer who finds a conflict after assignment recuses; the case returns for assignment. */
export function recuse(j, case_id, reviewer, at) {
  const c = j.cases.get(case_id);
  if (!c || !c.panel) return { ok: false, reason: 'not_assigned' };
  if (j.notices.has(case_id)) return { ok: false, reason: 'already_published' };
  if (!c.panel.reviewers.includes(reviewer)) return { ok: false, reason: 'not_assigned' };
  const kept = c.panel.reviewers.filter((r) => r !== reviewer);
  // Any judgment already sealed by the recused reviewer is discarded, not revealed.
  c.panel = new ReviewPanel({ case_id, evidence_digest: c.panel.evidence_digest, artifact_digest: c.panel.artifact_digest, reviewers: kept, conflicts: [] });
  c.recusals.push(reviewer);
  c.file.append('recused', { reviewer }, at);
  c.state = 'awaiting_assignment';
  return { ok: true, state: c.state };
}

/** What one reviewer sees: the evidence, their own sealed judgment, and only that a colleague has sealed. */
export function reviewerView(j, case_id, reviewer) {
  const c = j.cases.get(case_id);
  if (!c || !c.panel || !c.panel.reviewers.includes(reviewer)) return { ok: false, reason: 'not_assigned' };
  const mine = c.panel.sealed.get(reviewer);
  const colleagues = c.panel.reviewers.filter((r) => r !== reviewer);
  return {
    ok: true, case_id, version: c.version, target: c.target, label: c.label, reason: c.reason,
    evidence_digest: c.panel.evidence_digest,
    own: mine ? { judgment: mine.body.judgment, decision: mine.body.decision ?? null, sealed: true } : null,
    colleague_sealed: colleagues.map((r) => c.panel.sealed.has(r)).every(Boolean) && colleagues.length > 0,
    // Never: the colleague's judgment, decision or identity.
  };
}

export function seal(j, case_id, reviewer, assessment, at) {
  const c = j.cases.get(case_id);
  if (!c || !c.panel) return { ok: false, reason: 'not_assigned' };
  if (j.notices.has(case_id)) return { ok: false, reason: 'already_published' };
  const r = c.panel.submit(reviewer, assessment);
  if (r.ok) c.file.append('sealed', { reviewer, commitment: r.commitment }, at);
  return r;
}

/** The case's evidence or the artifact was edited: every earlier approval stops counting. */
export function edit(j, case_id, digests, at) {
  const c = j.cases.get(case_id);
  if (!c || !c.panel) return { ok: false, reason: 'not_assigned' };
  if (j.notices.has(case_id)) return { ok: false, reason: 'already_published' };
  c.panel.changeDigests(digests);
  c.file.append('edited', digests, at);
  if (['publication_pending'].includes(c.state)) c.state = 'in_review';
  return { ok: true };
}

/** The approver sees nothing to compare until both judgments are sealed. */
export function approverView(j, case_id, approver) {
  const c = j.cases.get(case_id);
  if (!c || approver !== j.staff.approver) return { ok: false, reason: 'not_authorised' };
  if (!c.panel) return { ok: true, state: 'awaiting_assignment' };
  const cmp = c.panel.compare();
  if (cmp.state === 'pending') return { ok: true, state: 'pending', sealed: c.panel.sealed.size };
  return { ok: true, ...cmp };
}

export function adjudicate(j, case_id, approver, ruling, at) {
  const c = j.cases.get(case_id);
  if (!c || approver !== j.staff.approver) return { ok: false, reason: 'not_authorised' };
  if (j.notices.has(case_id)) return { ok: false, reason: 'already_published' };
  if (!c.panel || c.panel.sealed.size < 2) return { ok: false, reason: 'judgments_not_sealed' };
  const r = c.panel.adjudicate({ by: approver, ...ruling });
  if (r.ok) c.file.append('adjudicated', { by: approver, judgment: ruling.judgment }, at);
  return r;
}

/** Fold the panel into the recipient-facing state without publishing. */
export function settle(j, case_id) {
  const c = j.cases.get(case_id);
  if (j.notices.has(case_id) || !c.panel) return c.state;
  const cmp = c.panel.compare();
  if (cmp.state === 'pending') c.state = c.panel.reviewers.length >= 2 ? 'in_review' : 'awaiting_assignment';
  else if (cmp.state === 'withheld') c.state = 'disputed';
  else if (cmp.state === 'invalidated') c.state = 'in_review';
  else if (cmp.judgment === 'insufficient_evidence') c.state = 'insufficient_evidence';
  else if (cmp.judgment === 'no_judgment') c.state = 'no_judgment';
  else if (cmp.decision === 'uphold') c.state = 'upheld';
  else if (cmp.judgment === 'new_observation') c.state = 'new_event';
  else c.state = 'publication_pending';
  return c.state;
}

/**
 * Publish this decision for this exact version. Requires an approval or
 * adjudication on the current digests. replacement: { version, statements, available }
 * for a correction; a new event publishes nothing over the original.
 */
export function publish(j, case_id, approver, { at, replacement, deliveries = [] }) {
  const c = j.cases.get(case_id);
  if (!c) return { ok: false, reason: 'unknown_case' };
  if (approver !== j.staff.approver) return { ok: false, reason: 'not_authorised' };
  if (j.notices.has(case_id)) return { ok: false, reason: 'already_published' };
  const cmp = c.panel ? c.panel.compare() : { state: 'pending' };
  if (!['approved', 'adjudicated'].includes(cmp.state)) return { ok: false, reason: cmp.state === 'invalidated' ? 'stale_approval' : 'not_approved' };
  const cls = classify(cmp.judgment);
  const original = j.artifacts.get(c.version);
  // A delivery to an account whose access was revoked or restricted is not attempted.
  const live = deliveries.filter((d) => {
    const g = j.grants.find((x) => x.viewer === d.recipient && x.book_id === original.book_id);
    return g && !g.restricted && !(g.revoked_at && Date.parse(g.revoked_at) <= Date.parse(at));
  });
  const suppressed = deliveries.length - live.length;
  let outcome = { replaced: [], unaffected: original.statements.map((s) => s.id).sort(), added: [], restricted: null };
  let nextState = c.state, nextArtifact = null;
  if (cmp.judgment === 'new_observation') {
    nextState = 'new_event';
  } else if (cls.changes_value && cmp.decision !== 'uphold') {
    if (!replacement) return { ok: false, reason: 'replacement_required' };
    if (typeof replacement.version !== 'string' || !replacement.version.trim() || !Array.isArray(replacement.statements)) return { ok: false, reason: 'invalid_replacement' };
    if (j.artifacts.has(replacement.version)) return { ok: false, reason: 'replacement_version_exists' };
    if (original.replaced_by || original.status !== 'current') return { ok: false, reason: 'version_already_superseded' };
    const statements = structuredClone(replacement.statements);
    if (statements.some((s) => !s || typeof s.id !== 'string' || !s.id || !Object.hasOwn(s, 'value')) ||
        new Set(statements.map((s) => s.id)).size !== statements.length) return { ok: false, reason: 'invalid_replacement' };
    // Replaced: statements whose value differs in the replacement. Everything else still stands.
    const after = new Map(statements.map((r) => [r.id, r.value]));
    const same = (s) => after.has(s.id) && canonicalJson(after.get(s.id)) === canonicalJson(s.value);
    const hit = original.statements.filter((s) => !same(s));
    outcome = {
      replaced: hit.map((s) => ({ id: s.id, effective_at: s.effective_at, before: s.value, after: after.has(s.id) ? after.get(s.id) : { status: 'withdrawn', value: null } })),
      unaffected: original.statements.filter(same).map((s) => s.id).sort(), added: [], restricted: null,
    };
    nextArtifact = { ...structuredClone(original), version: replacement.version, statements, available: replacement.available !== false,
      replaces: original.version, replaced_by: null, status: 'current', published_at: at };
    nextState = cmp.judgment === 'withdrawal' ? 'withdrawn' : 'corrected';
  } else {
    nextState = cmp.decision === 'uphold' ? 'upheld' : c.state;
  }
  // Prepare the notice before applying any version or case changes. If notice
  // preparation fails, the reviewed case can retry with the original intact.
  let n;
  try { n = buildNotice({ caseFile: c.file, authority: approver, version: c.version, effective_at: at, outcome, deliveries: live }); }
  catch (e) { if (e instanceof TypeError) return { ok: false, reason: 'invalid_notice_delivery' }; throw e; }
  if (!n.ok) return n;
  if (nextArtifact) {
    j.artifacts.set(nextArtifact.version, nextArtifact);
    original.replaced_by = nextArtifact.version;
    original.status = nextState;
    c.replacement = nextArtifact.version;
    for (const g of j.grants) if (g.book_id === original.book_id && g.versions.includes(original.version) && !g.versions.includes(nextArtifact.version)) g.versions.push(nextArtifact.version);
  }
  c.state = nextState;
  c.outcome = outcome;
  c.file.append('published', { state: c.state, replacement: c.replacement, digest: digest(n.notice) }, at);
  j.notices.set(case_id, structuredClone({ ...n, suppressed }));
  return structuredClone({ ok: true, state: c.state, notice: n.notice, deliveries: n.deliveries, suppressed });
}

/* ---------- recipient side ---------- */

/**
 * The recipient's case status. Restricted or revoked access returns a
 * minimal status: no history, no values, no reviewer identity, no notes.
 */
export function recipientStatus(j, case_id, viewer, at) {
  const c = j.cases.get(case_id);
  if (!c || c.viewer !== viewer) return { case_id, status: 'restricted', text: STATUS_TEXT.restricted };
  const access = grantFor(j, viewer, c.version, at);
  if (!access.ok) return { case_id, status: 'restricted', text: STATUS_TEXT.restricted };
  const state = RECIPIENT_STATES.includes(c.state) ? c.state : 'in_review';
  const out = {
    case_id, status: state, text: STATUS_TEXT[state], version: c.version, target: { kind: c.target.kind, id: c.target.id, label: c.label },
    opened_at: c.opened_at, return_to: { version: c.version, target: c.target.id },
  };
  if (c.replacement) {
    const r = j.artifacts.get(c.replacement);
    out.replacement = r && r.available ? { version: r.version, available: true } : { version: c.replacement, available: false, text: 'The replacement is not available right now. The original stays readable and is marked as corrected.' };
  }
  if (c.outcome) {
    out.changed = c.outcome.replaced.map((x) => x.id);
    out.still_valid = c.outcome.unaffected;
  }
  const n = j.notices.get(case_id);
  if (n) {
    const t = n.deliveries.tally;
    // Failed, pending and delivered are distinct, and none of them means "read".
    out.notice = { failed: t.failed, pending: t.pending, delivered: t.delivered, read_confirmed: t.read_confirmed,
      text: t.failed ? 'We could not deliver the notice to every channel. This page shows the current status.' : 'Notice sent. Delivery does not mean it was read.' };
    out.offline_copies = OFFLINE_NOTE;
  }
  return out;
}

/** Revocation and restore inputs (synthetic until #751). */
export function revoke(j, viewer, book_id, at) {
  for (const g of j.grants) if (g.viewer === viewer && g.book_id === book_id) g.revoked_at = at;
}
export function restoreProfile(j, viewer, book_id, { restricted }) {
  for (const g of j.grants) if (g.viewer === viewer && g.book_id === book_id) { g.revoked_at = null; g.restricted = !!restricted; }
}

/* ---------- one version status for every surface ---------- */

/** The status of one version, as report history, the HTML page and print show it. */
export function versionStatus(j, version) {
  const a = j.artifacts.get(version);
  if (!a) return null;
  const status = a.status === 'corrected' ? 'corrected' : a.status === 'withdrawn' ? 'withdrawn' : 'current';
  const s = { version, status, text: STATUS_TEXT[status], replaced_by: a.replaced_by, replaces: a.replaces };
  const open = [...j.cases.values()].filter((c) => c.version === version && ['received', 'awaiting_assignment', 'in_review', 'disputed', 'publication_pending', 'no_judgment'].includes(c.state));
  if (status === 'current' && open.length) s.under_challenge = open.map((c) => c.target.id).sort();
  return s;
}

/** Render one version status line for a surface. The words are the same everywhere. */
export function renderStatus(s, surface) {
  const links = [s.replaces ? `Replaces ${s.replaces}.` : '', s.replaced_by ? `Replaced by ${s.replaced_by}.` : ''].filter(Boolean).join(' ');
  const challenge = s.under_challenge ? `Under challenge: ${s.under_challenge.join(', ')}.` : '';
  const line = [`Version ${s.version}: ${s.text}`, links, challenge].filter(Boolean).join(' ');
  if (surface === 'history') return line;
  if (surface === 'html') return `<p class="version-status" role="status" data-status="${s.status}">${esc(line)}</p>`;
  if (surface === 'print') return `[${s.status.toUpperCase()}] ${line}`;
  throw new TypeError(`unknown surface ${surface}`);
}

export const _internal = { NOTICE_STATES, OFFLINE_NOTE };

/* ---------- helpers ---------- */

function esc(s) { return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }
function digest(x) { return 'sha256:' + hex(sha256(new TextEncoder().encode(canonicalJson(x)))); }
function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
function hex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }
