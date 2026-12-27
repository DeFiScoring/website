// worker/handlers/client-policies.js
// ----------------------------------------------------------------------------
// Investment policies and limit exceptions of a client book (#827), under
// /api/v2/reports. client-books.js adds these to its routes, behind the same
// session check and the client_books flag. Who may do what is decided in
// worker/lib/pro/policies.js. Contract: docs/data-contracts/risk-mandate.md.
//
// The caller sends the frozen portfolio with each question. It is used for the
// answer and not stored; only its digest is kept.
// ----------------------------------------------------------------------------

import * as P from "../lib/pro/policies.js";

/** Engineering limits that keep one request and one book small. Not plan allowances. */
export const POLICY_LIMITS = Object.freeze({ policies: 50, revisions: 100, exceptions: 500, positions: 2000, groups: 10 });
const NAME = 128;
const name = (v) => typeof v === "string" && v.trim() !== "" && v.length <= NAME;
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const only = (v, keys) => plain(v) && Object.keys(v).every((k) => keys.includes(k));

/** The first thing wrong with the portfolio or its cutoff, or null. Values are decimal strings: a JSON number may already be rounded. */
function badPortfolio({ positions, at }, now) {
  if (!Array.isArray(positions) || !positions.length) return ["positions_required"];
  if (positions.length > POLICY_LIMITS.positions) return ["too_many_positions", { max: POLICY_LIMITS.positions }];
  for (const [i, p] of positions.entries()) {
    const fine = only(p, ["position_id", "value", "assessed", "groups"]) && name(p.position_id)
      && (p.value === null || (typeof p.value === "string" && /^-?\d{1,30}(\.\d{1,18})?$/.test(p.value)))
      && (p.assessed === undefined || typeof p.assessed === "boolean")
      && plain(p.groups) && Object.keys(p.groups).length <= POLICY_LIMITS.groups && Object.entries(p.groups).every(([k, v]) => name(k) && (v === null || name(v)));
    if (!fine) return ["invalid_position", { index: i }];
  }
  // A cutoff that has not happened yet has no frozen portfolio.
  if (typeof at !== "string" || !(Date.parse(at) <= Date.parse(now))) return ["invalid_cutoff"];
  return null;
}
const POLICY_KEYS = ["id", "effective_from", "effective_to", "owner", "scope", "denominator", "threshold", "severity", "override_expiry_days", "required_review"];
const goodPolicy = (p) => only(p, POLICY_KEYS) && /^[A-Za-z0-9_.-]{1,64}$/.test(p.id) && only(p.scope, ["group_by"]) && only(p.threshold, ["percent", "op"])
  && typeof p.threshold.percent === "string" && p.threshold.percent.length <= 40;

/** t: the helpers of client-books.js. */
export function policyRoutes({ member, denied, refuse, ok, line, id, count, textMax }) {
  const answer = (r, status = 200) => {
    const { ok: done, status: code, reason, ...body } = r;
    return done ? ok(body, status) : refuse(reason, code, body);
  };
  return {
    "GET books/:id/policies": async (c) => answer(await P.listPolicies(c.db, { book_id: c.ref, actor: c.user.id, now: c.now })),

    "POST books/:id/policies": async (c) => {
      const a = await member(c, c.ref, "edit");
      if (!a.ok) return denied(a);
      const { policy } = c.body;
      if (!goodPolicy(policy)) return refuse("invalid_policy", 400);
      const had = await count(c, "SELECT COUNT(*) AS n FROM pro_policy_revisions WHERE book_id = ? AND policy_id = ?", c.ref, policy.id);
      if (had >= POLICY_LIMITS.revisions) return refuse("limit_reached", 409);
      if (!had && await count(c, "SELECT COUNT(DISTINCT policy_id) AS n FROM pro_policy_revisions WHERE book_id = ?", c.ref) >= POLICY_LIMITS.policies) return refuse("limit_reached", 409);
      return answer(await P.proposeRevision(c.db, { book_id: c.ref, actor: c.user.id, policy, now: c.now }), 201);
    },

    "GET books/:id/policies/:ref": async (c) => answer(await P.policyInForce(c.db, { book_id: c.ref, policy_id: c.subRef, actor: c.user.id, now: c.now })),

    // preview: the dry run of a proposed version. accept: put it in force, naming that dry run.
    // review: the policy in force on this portfolio, with its exceptions. With known_at, as it stood on that day.
    "POST books/:id/policies/:ref": async (c) => {
      const a = await member(c, c.ref, "read");
      if (!a.ok) return denied(a);
      const { action, version, positions, at, dry_run_digest, known_at } = c.body;
      if (!["preview", "accept", "review"].includes(action)) return refuse("invalid_action", 400);
      if (action !== "review" && !Number.isSafeInteger(version)) return refuse("version_required", 400);
      const bad = badPortfolio(c.body, c.now);
      if (bad) return refuse(bad[0], 400, bad[1]);
      const q = { book_id: c.ref, policy_id: c.subRef, version, actor: c.user.id, positions, at, now: c.now };
      if (action === "review") return answer(await P.reviewPolicy(c.db, { ...q, known_at }));
      return answer(await (action === "accept" ? P.acceptRevision(c.db, { ...q, dry_run_digest }) : P.previewRevision(c.db, q)));
    },

    "GET books/:id/exceptions": async (c) => answer(await P.listExceptions(c.db, { book_id: c.ref, actor: c.user.id, now: c.now })),

    "POST books/:id/exceptions": async (c) => {
      const a = await member(c, c.ref, "edit");
      if (!a.ok) return denied(a);
      const { policy_id, group_key, assigned_to, expires_at, evidence_ids, positions, at } = c.body;
      if (!name(policy_id)) return refuse("invalid_policy", 400);
      const reason = line(c.body.reason, textMax);
      if (!reason) return refuse("reason_required", 400);
      const bad = badPortfolio(c.body, c.now);
      if (bad) return refuse(bad[0], 400, bad[1]);
      if (await count(c, "SELECT COUNT(*) AS n FROM pro_policy_exceptions WHERE book_id = ?", c.ref) >= POLICY_LIMITS.exceptions) return refuse("limit_reached", 409);
      return answer(await P.requestException(c.db, { exception_id: id("ex"), book_id: c.ref, policy_id, group_key, actor: c.user.id, assigned_to, expires_at, reason, evidence_ids, positions, at, now: c.now }), 201);
    },

    // The decision names the version the person was looking at.
    "POST exceptions/:id/state": async (c) => {
      const { to, expected_version } = c.body;
      if (!Number.isSafeInteger(expected_version)) return refuse("expected_version_required", 400);
      const ex = await c.db.prepare("SELECT book_id FROM pro_policy_exceptions WHERE exception_id = ?").bind(c.ref).first();
      if (!ex || !(await member(c, ex.book_id, "read")).ok) return refuse("not_found", 404);
      const reason = line(c.body.reason, textMax);
      if (!reason) return refuse("reason_required", 400);
      return answer(await P.decideException(c.db, { exception_id: c.ref, to, actor: c.user.id, reason, expected_version, now: c.now }));
    },
  };
}
