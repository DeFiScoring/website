// Stored investment policies and limit exceptions (migration 0085, #827): who
// may record what, what the database refuses whatever code asks, and what
// account export and deletion do with the tables.
//
// Real migrations over the D1 shim and the real limit engine. Synthetic ids
// and holdings only. No network. Run: node test/pro-policies.mjs
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import * as B from "../worker/lib/pro/books.js";
import * as P from "../worker/lib/pro/policies.js";
import { eraseAccountRiskData } from "../worker/lib/account-delete.js";
import { SECTIONS } from "../worker/lib/account-export.js";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)}`); };
const refused = async (fn) => { try { await fn(); return null; } catch (e) { return String(e.message); } };

const DAY = 864e5, T0 = Date.parse("2026-12-10T12:00:00.000Z"), day = (n) => new Date(T0 + n * DAY).toISOString();
const NOW = day(0), AT = day(-1);
const TABLES = ["pro_policy_revisions", "pro_policy_exceptions", "pro_policy_exception_events"];
const pos = (id, value, issuer) => ({ position_id: id, value, assessed: true, groups: { issuer } });
// issuer-x holds exactly `share` percent of 10000.
const book = (share) => [pos("p1", String(share * 100), "issuer-x"), pos("p2", String(10000 - share * 100), "issuer-y")];
const POLICY = { id: "issuer-limit", effective_from: day(-30), effective_to: null, owner: "u-owner", scope: { group_by: "issuer" }, denominator: "portfolio_value",
  threshold: { percent: "80", op: "gt" }, severity: "breach", override_expiry_days: 30, required_review: "reviewer" };

async function setup(who = "u-owner", db = new D1(MIGRATIONS)) {
  const book_id = `bk_${who}`;
  await B.createBook(db, { book_id, org_id: who, owner_user_id: who, kind: "client", client_alias: "Alias", purpose: "client_review", now: NOW });
  for (const [user_id, role] of [["u-analyst", "analyst"], ["u-reviewer", "reviewer"], ["u-reviewer2", "reviewer"], ["u-client", "client_viewer"]])
    await B.grantMandate(db, { mandate_id: `md_${who}_${user_id}`, book_id, user_id, role, purpose: "client_review", expires_at: day(300), now: NOW });
  return { db, book_id };
}
const accept = async (db, book_id, version, positions, actor = "u-reviewer", now = NOW) => {
  const seen = await P.previewRevision(db, { book_id, policy_id: POLICY.id, version, actor, positions, at: AT, now });
  return P.acceptRevision(db, { book_id, policy_id: POLICY.id, version, actor, positions, at: AT, dry_run_digest: seen.dry_run_digest, now });
};
const review = (db, book_id, positions, now = NOW, actor = "u-owner") => P.reviewPolicy(db, { book_id, policy_id: POLICY.id, actor, positions, at: AT, now });
const ask = (db, book_id, more = {}) => P.requestException(db, { exception_id: "ex1", book_id, policy_id: POLICY.id, group_key: "issuer-x", actor: "u-analyst", assigned_to: "u-owner",
  expires_at: day(10), reason: "Reduce by the next rebalance.", evidence_ids: ["ev-2", "ev-1", "ev-1"], positions: book(81), at: AT, now: NOW, ...more });
const rows = (db, t) => db.db.prepare(`SELECT * FROM ${t}`).all();
const row = (r, key = "issuer-x") => r.decisions.find((d) => d.key === key);

console.log("a policy revision");
{
  const { db, book_id } = await setup();
  const propose = (more = {}, actor = "u-owner") => P.proposeRevision(db, { book_id, actor, policy: { ...POLICY, ...more }, now: NOW });
  const bad = [[await propose({ threshold: { percent: "eighty", op: "gt" } }), "invalid_policy"], [await propose({ denominator: "guess" }), "invalid_policy"], [await propose({ id: "" }), "invalid_policy"],
    [await propose({ required_review: "risk_committee" }), "required_review_is_not_a_book_role"], [await propose({ owner: "u-stranger" }), "policy_owner_has_no_access"],
    [await propose({ owner: "u-client" }), "policy_owner_has_no_access"], [await propose({}, "u-reviewer"), "role_not_permitted"], [await propose({}, "u-client"), "role_not_permitted"], [await propose({}, "u-stranger"), "not_found"]];
  check("an incomplete policy, an unknown review, an owner without access and a role that cannot edit are refused", bad.every(([r, why]) => !r.ok && r.reason === why) && rows(db, "pro_policy_revisions").length === 0, bad);
  const v1 = await propose({ note: "free text a caller adds", version: 99 });
  const stored = JSON.parse(rows(db, "pro_policy_revisions")[0].policy_json);
  check("the store numbers the revision and keeps only the typed fields", v1.ok && v1.version === 1 && v1.based_on === 0 && stored.version === 1 && !("note" in stored), { v1, stored });
  const before = await review(db, book_id, book(81));
  check("a proposed revision is not in force", !before.ok && before.reason === "no_policy_in_force", before);

  const seen = await P.previewRevision(db, { book_id, policy_id: POLICY.id, version: 1, actor: "u-owner", positions: book(81), at: AT, now: NOW });
  check("the dry run shows the result and accepts nothing", seen.ok && row(seen.comparison.proposed).state === "breach" && rows(db, "pro_policy_revisions")[0].accepted_at === null, seen);
  const args = { book_id, policy_id: POLICY.id, version: 1, positions: book(81), at: AT, dry_run_digest: seen.dry_run_digest, now: NOW };
  const own = await P.acceptRevision(db, { ...args, actor: "u-owner" }), other = await P.acceptRevision(db, { ...args, actor: "u-reviewer", positions: book(80) }), none = await P.acceptRevision(db, { ...args, actor: "u-reviewer", dry_run_digest: undefined });
  check("the owner cannot accept, and a reviewer cannot accept on a portfolio or dry run they did not see", own.reason === "role_not_permitted" && other.reason === "dry_run_changed" && none.reason === "dry_run_changed", { own, other, none });
  const ok = await P.acceptRevision(db, { ...args, actor: "u-reviewer" }), again = await P.acceptRevision(db, { ...args, actor: "u-reviewer2" });
  check("a reviewer accepts once", ok.ok && again.reason === "already_accepted", { ok, again });

  const at80 = [[book(80), "clear"], [[pos("p1", "8004", "issuer-x"), pos("p2", "1996", "issuer-y")], "breach"], [[pos("p1", "8006", "issuer-x"), pos("p2", "1994", "issuer-y")], "breach"],
    [[pos("p1", "8000", "issuer-x"), pos("p2", null, "issuer-y")], "indeterminate"]];
  const got = []; for (const [p] of at80) got.push(row(await review(db, book_id, p)).state);
  check("a limit of 80%: 80% is clear, 80.04% and 80.06% breach, and a missing valuation is indeterminate", got.every((g, i) => g === at80[i][1]), got);

  const v2 = await propose({ threshold: { percent: "85", op: "gt" } }), v3 = await propose({ threshold: { percent: "70", op: "gt" } });
  const a3 = await accept(db, book_id, 3, book(81)), a2 = await P.previewRevision(db, { book_id, policy_id: POLICY.id, version: 2, actor: "u-reviewer", positions: book(81), at: AT, now: NOW });
  check("two revisions from one version: after one is accepted the other cannot be", v2.based_on === 1 && v3.based_on === 1 && a3.ok && a2.reason === "policy_in_force_changed" && a2.in_force === 3, { v2, v3, a3, a2 });
  const now3 = await review(db, book_id, book(75));
  check("the decision names the policy version it used", now3.policy_version === 3 && row(now3).state === "breach", now3);
  const race = await refused(() => db.prepare("UPDATE pro_policy_revisions SET accepted_by = 'u-reviewer', accepted_at = ?, positions_digest = 'x', dry_run_digest = 'y' WHERE version = 2").bind(NOW).run());
  check("the database refuses a second successor of one version", /UNIQUE/.test(race), race);
}

console.log("a version that starts later");
{
  const { db, book_id } = await setup();
  const propose = (more = {}) => P.proposeRevision(db, { book_id, actor: "u-owner", policy: { ...POLICY, ...more }, now: NOW });
  const inForce = (now) => P.policyInForce(db, { book_id, policy_id: POLICY.id, actor: "u-owner", now });
  const on = (at, positions, now = at) => P.reviewPolicy(db, { book_id, policy_id: POLICY.id, actor: "u-owner", positions, at, now });
  await propose(); await accept(db, book_id, 1, book(81));
  await ask(db, book_id, { expires_at: day(30) });
  await P.decideException(db, { exception_id: "ex1", to: "approved", actor: "u-reviewer", reason: "Until the rebalance.", now: NOW });

  await propose({ threshold: { percent: "70", op: "gt" }, effective_from: day(30) });
  const seen = await P.previewRevision(db, { book_id, policy_id: POLICY.id, version: 2, actor: "u-reviewer", positions: book(75), at: AT, now: NOW });
  check("its dry run tests it as of its start, against the version it replaces", seen.tested_as_of === day(30) && row(seen.comparison.proposed)?.state === "breach" && row(seen.comparison.current)?.state === "clear" && seen.comparison.changes.find((c) => c.key === "issuer-x").changed, seen);
  const a2 = await accept(db, book_id, 2, book(75)), today = await on(NOW, book(81));
  check("accepting it leaves today's limit and today's exception in place", a2.ok && today.policy_version === 1 && row(today)?.state === "breach" && row(today).excepted === true, today);
  const now1 = await inForce(NOW);
  check("the version in force is the old one, and the next one is announced with its date", now1.version === 1 && now1.next?.version === 2 && now1.next.effective_from === day(30), now1);
  const asked = await ask(db, book_id, { exception_id: "ex2" }), ok = await P.decideException(db, { exception_id: "ex2", to: "approved", actor: "u-reviewer", reason: "Fine.", now: NOW });
  check("an exception to today's limit can still be asked for and approved", asked.ok && asked.policy_version === 1 && ok.ok, { asked, ok });
  await ask(db, book_id, { exception_id: "ex3", expires_at: day(30) });

  const ms = (n, d) => new Date(T0 + n * DAY + d).toISOString();
  const last = await on(ms(30, -1), book(75)), first = await on(day(30), book(75));
  check("one millisecond before the start the old limit applies, and at the start the new one", last.policy_version === 1 && row(last).state === "clear" && first.policy_version === 2 && row(first).state === "breach" && row(first).exception === null, { last, first });
  check("the version in force changes at the same instant", (await inForce(ms(30, -1))).version === 1 && (await inForce(day(30))).version === 2 && (await inForce(day(30))).next === null, null);
  const past = await on(day(5), book(81), day(40));
  check("an older portfolio reviewed later is tested by the limit of its own date", past.policy_version === 1 && past.at === day(5) && row(past).state === "breach", past);
  const lateAsk = await ask(db, book_id, { exception_id: "ex4", at: day(5), now: day(40), expires_at: day(45) }), lateOk = await P.decideException(db, { exception_id: "ex3", to: "approved", actor: "u-reviewer", reason: "x", now: day(30) });
  check("a portfolio from before the limit started cannot support an exception to it", !lateAsk.ok && lateAsk.reason === "portfolio_outside_policy_dates" && lateAsk.policy_version === 2 && !lateOk.ok, { lateAsk, lateOk });

  const interim = await propose({ threshold: { percent: "90", op: "gt" } }), dry = await P.previewRevision(db, { book_id, policy_id: POLICY.id, version: interim.version, actor: "u-reviewer", positions: book(81), at: AT, now: NOW });
  check("a dry run compares with the version it replaces on that date, not with one still to start", dry.ok && dry.tested_as_of === AT && dry.comparison.current?.policy_version === 1 && row(dry.comparison.current)?.state === "breach", dry);

  const v3 = await propose({ threshold: { percent: "60", op: "gt" }, effective_from: day(10), effective_to: day(20) }), a3 = await accept(db, book_id, v3.version, book(65));
  check("the next proposal is based on the last accepted version, started or not", v3.based_on === 2 && a3.ok, { v3, a3 });
  const at15 = await on(day(15), book(65)), at20 = await on(day(20), book(81)), at35 = await inForce(day(35)), now3 = await inForce(NOW);
  check("a newer version replaces every older one from its start, including one that had not started", at15.policy_version === 4 && row(at15).state === "breach" && now3.version === 1 && now3.next.version === 4 && now3.next.effective_from === day(10), { at15, now3 });
  check("when it ends, no older limit comes back by itself: the answer says none is in force, never clear", !at20.ok && at20.reason === "no_policy_in_force" && !("decisions" in at20) && at35.reason === "no_policy_in_force" && at35.next === null, { at20, at35 });
  const v0 = await setup("u-second", db), first0 = { ...POLICY, owner: "u-second", effective_from: day(3) };
  await P.proposeRevision(db, { book_id: v0.book_id, actor: "u-second", policy: first0, now: NOW }); await accept(db, v0.book_id, 1, book(81));
  const soon = await P.policyInForce(db, { book_id: v0.book_id, policy_id: POLICY.id, actor: "u-second", now: NOW });
  check("a first policy that has not started is not in force, and its start is named", !soon.ok && soon.reason === "no_policy_in_force" && soon.next.effective_from === day(3), soon);
}
{
  // Every order of starts and ends, against a direct reading of the rule, one day at a time.
  let seed = 827, bad = null, tested = 0;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  for (let i = 0; i < 2000 && !bad; i++) {
    const list = Array.from({ length: 1 + rnd(5) }, (_, k) => { const from = rnd(12), to = rnd(3) ? null : from + 1 + rnd(6); return { version: k + 1, from, to, policy: { effective_from: day(from), effective_to: to === null ? null : day(to) } }; });
    const at = (t) => { let v = null; for (const r of list) if (r.from <= t) v = r; return v && (v.to === null || t < v.to) ? v.version : null; };
    const top = (t) => { let v = null; for (const r of list) if (r.from <= t) v = r; return v?.version ?? null; };
    for (let t = -1; t < 20; t++) {
      let next = null; for (let u = t + 1; u < 20 && next === null; u++) if (top(u) !== top(u - 1)) next = top(u);
      const got = [P.inForceAt(list, day(t))?.version ?? null, P.nextAfter(list, day(t))?.version ?? null];
      tested++; if (got[0] !== at(t) || got[1] !== next) bad = { list, t, got, want: [at(t), next] };
    }
  }
  check(`the version in force and the next one match a day-by-day reading of the rule (${tested} dates)`, !bad && tested === 42000, bad);
}

console.log("an exception");
{
  const { db, book_id } = await setup();
  await P.proposeRevision(db, { book_id, actor: "u-owner", policy: POLICY, now: NOW });
  const early = await ask(db, book_id);
  await accept(db, book_id, 1, book(81));
  const bad = [[early, "no_policy_in_force"], [await ask(db, book_id, { positions: book(80) }), "no_breach"], [await ask(db, book_id, { positions: [pos("p1", "1", "issuer-x"), pos("p2", null, "issuer-y")] }), "no_breach"],
    [await ask(db, book_id, { group_key: "issuer-z" }), "no_breach"], [await ask(db, book_id, { reason: " " }), "reason_required"], [await ask(db, book_id, { expires_at: NOW }), "invalid_expiry"], [await ask(db, book_id, { expires_at: "soon" }), "invalid_expiry"],
    [await ask(db, book_id, { expires_at: day(31) }), "expiry_beyond_policy_limit"], [await ask(db, book_id, { assigned_to: "u-client" }), "assignee_has_no_access"], [await ask(db, book_id, { positions: [null] }), "positions_required"],
    [await ask(db, book_id, { actor: "u-reviewer" }), "role_not_permitted"], [await ask(db, book_id, { actor: "u-stranger" }), "not_found"], [await ask(db, book_id, { now: "x" }), "invalid_clock"]];
  check("a request needs a policy in force, a breach, a reason, an expiry within the limit and a person with access", bad.every(([r, why]) => !r.ok && r.reason === why) && rows(db, "pro_policy_exceptions").length === 0, bad);
  const limit = await ask(db, book_id, { exception_id: "ex-limit", expires_at: day(30) });
  check("an expiry exactly at the policy's limit is allowed", limit.ok, limit);
  await P.decideException(db, { exception_id: "ex-limit", to: "withdrawn", actor: "u-analyst", reason: "not needed", now: NOW });

  const asked = await ask(db, book_id), twice = await ask(db, book_id);
  const waiting = row(await review(db, book_id, book(81)));
  check("a request alone excuses nothing, and its id cannot be used again", asked.ok && twice.reason === "exception_exists" && waiting.state === "breach" && waiting.excepted === false, { asked, twice, waiting });
  const decide = (more) => P.decideException(db, { exception_id: "ex1", to: "approved", actor: "u-reviewer", reason: "Accepted until the rebalance.", now: NOW, ...more });
  const no = [[await decide({ actor: "u-analyst" }), "role_not_permitted"], [await decide({ actor: "u-owner" }), "role_not_permitted"], [await decide({ actor: "u-stranger" }), "not_found"], [await decide({ actor: "u-client" }), "role_not_permitted"],
    [await decide({ reason: "" }), "reason_required"], [await decide({ expected_version: 7 }), "stale_version"], [await decide({ now: day(10) }), "exception_expired"], [await decide({ to: "proposed" }), "invalid_state"]];
  check("only a reviewer decides, with a reason, on the current version and before the expiry", no.every(([r, why]) => !r.ok && r.reason === why), no);
  const both = await Promise.all([decide({ expected_version: 1 }), decide({ expected_version: 1, actor: "u-reviewer2", to: "rejected" })]);
  check("of two reviewers deciding at once, one wins", both.filter((r) => r.ok).length === 1, both);
  const won = both[0].ok, live = row(await review(db, book_id, book(81)));
  check("the breach is still shown, with the exception and its whole review trace", live.state === "breach" && live.excepted === won && live.exception.assigned_to === "u-owner" && live.exception.trace.length === 2 && live.exception.trace.every((t) => t.by && t.role && t.reason && t.at), live);
  const late = row(await review(db, book_id, book(81), day(10)));
  check("at its expiry the exception no longer excuses the breach", late.state === "breach" && !late.excepted && late.exception.state === "expired", late);
  check("evidence ids are kept once each, sorted", rows(db, "pro_policy_exceptions").find((r) => r.exception_id === "ex1").evidence_json === '["ev-1","ev-2"]', rows(db, "pro_policy_exceptions"));

  await P.proposeRevision(db, { book_id, actor: "u-owner", policy: { ...POLICY, threshold: { percent: "75", op: "gt" } }, now: NOW });
  await ask(db, book_id, { exception_id: "ex-old" });
  await accept(db, book_id, 2, book(81));
  const old = row(await review(db, book_id, book(81))), stale = await decide({ exception_id: "ex-old" });
  check("a new policy version drops every exception of the old one, and an open request for the old one cannot be approved", old.state === "breach" && old.exception === null && stale.reason === "policy_in_force_changed", { old, stale });
}
{
  const { db, book_id } = await setup();
  await P.proposeRevision(db, { book_id, actor: "u-owner", policy: POLICY, now: NOW });
  await accept(db, book_id, 1, book(81));
  await ask(db, book_id, { exception_id: "ex-no" });
  await P.decideException(db, { exception_id: "ex-no", to: "rejected", actor: "u-reviewer", reason: "Not justified.", now: NOW });
  await ask(db, book_id, { exception_id: "ex-yes" });
  await P.decideException(db, { exception_id: "ex-yes", to: "approved", actor: "u-reviewer2", reason: "Fine.", now: NOW });
  const d = row(await review(db, book_id, book(81)));
  check("a rejection is not undone by a second request while it has not expired", d.excepted === false && d.exception.state === "rejected", d);
  const back = await P.decideException(db, { exception_id: "ex-no", to: "approved", actor: "u-reviewer", reason: "x", now: NOW });
  const gone = await P.decideException(db, { exception_id: "ex-yes", to: "withdrawn", actor: "u-reviewer2", reason: "Risk changed.", now: NOW });
  check("a rejection is final, and an approval can be withdrawn", back.reason === "transition_not_allowed" && gone.ok, { back, gone });

  // A person who asked as an analyst and later became a reviewer still cannot approve their own request.
  await ask(db, book_id, { exception_id: "ex-self" });
  await B.grantMandate(db, { mandate_id: "md_switch", book_id, user_id: "u-analyst", role: "reviewer", purpose: "client_review", expires_at: day(300), now: NOW });
  const self = await P.decideException(db, { exception_id: "ex-self", to: "approved", actor: "u-analyst", reason: "x", now: NOW });
  await B.revokeMandate(db, { mandate_id: "md_u-owner_u-reviewer", now: NOW });
  const revoked = await P.decideException(db, { exception_id: "ex-self", to: "approved", actor: "u-reviewer", reason: "x", now: NOW });
  check("nobody approves their own request, whatever role they hold now, and a revoked reviewer decides nothing", self.reason === "self_approval" && revoked.reason === "not_found", { self, revoked });

  console.log("what the database refuses, whatever code asks");
  await P.proposeRevision(db, { book_id, actor: "u-owner", policy: POLICY, now: NOW }); // version 2, not accepted
  const snap = () => JSON.stringify(TABLES.map((t) => rows(db, t)));
  const before = snap(), run = (sql, ...a) => refused(() => db.prepare(sql).bind(...a).run());
  const tries = [
    await run("UPDATE pro_policy_revisions SET policy_json = '{}'"), await run("UPDATE pro_policy_revisions SET accepted_at = NULL, accepted_by = NULL, positions_digest = NULL, dry_run_digest = NULL"),
    await run("DELETE FROM pro_policy_revisions"), await run("INSERT OR REPLACE INTO pro_policy_revisions (book_id, policy_id, version, based_on, policy_json, policy_digest, proposed_by, proposed_at) VALUES (?, ?, 1, 0, '{}', 'x', 'x', ?)", book_id, POLICY.id, NOW),
    ...await Promise.all(["expires_at", "assigned_to", "requested_by", "group_key", "policy_version", "positions_digest", "evidence_json", "book_id"].map((c) =>
      run(`UPDATE pro_policy_exceptions SET ${c} = 'x', state = 'withdrawn', row_version = row_version + 1 WHERE exception_id = 'ex-self'`))),
    await run("UPDATE pro_policy_revisions SET policy_json = '{}', accepted_by = 'x', accepted_at = 'x', positions_digest = 'x', dry_run_digest = 'x' WHERE version = 2"), await run("UPDATE pro_policy_exceptions SET state = 'approved', row_version = row_version + 1 WHERE exception_id = 'ex-no'"),
    await run("UPDATE pro_policy_exceptions SET state = 'approved' WHERE exception_id = 'ex-self'"), await run("DELETE FROM pro_policy_exceptions"),
    await run("INSERT INTO pro_policy_exceptions SELECT 'ex-new', book_id, policy_id, policy_version, group_key, 'approved', 1, requested_by, assigned_to, expires_at, positions_digest, evidence_json, created_at, updated_at FROM pro_policy_exceptions WHERE exception_id = 'ex-yes'"),
    await run("INSERT OR REPLACE INTO pro_policy_exceptions SELECT * FROM pro_policy_exceptions WHERE exception_id = 'ex-self'"),
    await run("UPDATE pro_policy_exception_events SET reason = 'x'"), await run("DELETE FROM pro_policy_exception_events"),
    await run("INSERT OR REPLACE INTO pro_policy_exception_events VALUES ('ex-no', 2, 'rejected', 'x', 'reviewer', 'x', ?)", NOW), await run("INSERT INTO pro_policy_exception_events VALUES ('ex-no', 3, 'approved', 'x', 'reviewer', 'x', ?)", NOW),
  ];
  check("history cannot be edited, deleted, replaced or invented", tries.every((e) => /is_fixed|append-only|refuses this entry/.test(e)) && snap() === before, tries);
  const selfRow = await refused(() => db.batch([db.prepare("UPDATE pro_policy_exceptions SET state = 'approved', row_version = 2 WHERE exception_id = 'ex-self'"),
    db.prepare("INSERT INTO pro_policy_exception_events VALUES ('ex-self', 2, 'approved', 'u-analyst', 'reviewer', 'x', ?)").bind(NOW)]));
  check("an approval by the person who asked is refused in the database too, and leaves nothing behind", /refuses this entry/.test(selfRow) && snap() === before, selfRow);
  const by = (who) => run("UPDATE pro_policy_revisions SET accepted_by = ?, accepted_at = ?, positions_digest = 'x', dry_run_digest = 'y' WHERE version = 2", who, NOW);
  const born = await run("INSERT INTO pro_policy_revisions VALUES (?, 'other', 1, 0, '{}', 'x', 'u-owner', ?, 'u-reviewer', ?, 'x', 'y')", book_id, NOW, NOW), own = await by("u-owner");
  check("a revision cannot be inserted as already accepted, or accepted by its own author, in the database either", /is_fixed/.test(born) && /CHECK/.test(own) && snap() === before, { born, own });
}

console.log("while a proposal waits, and limits that start in the past");
{
  const { db, book_id } = await setup();
  const propose = (more, now = NOW) => P.proposeRevision(db, { book_id, actor: "u-owner", policy: { ...POLICY, ...more }, now });
  await propose({ owner: "u-analyst" });
  await B.removeMember(db, { book_id, user_id: "u-analyst", now: NOW });
  const left = await accept(db, book_id, 1, book(81));
  check("a policy whose owner lost access while it waited is not put in force", left.reason === "policy_owner_has_no_access" && rows(db, "pro_policy_revisions")[0].accepted_at === null, left);
  await propose({ effective_from: day(-30) }); await accept(db, book_id, 2, book(81), "u-reviewer", NOW);
  const old = await review(db, book_id, book(81));   // the portfolio is from the day before the acceptance
  const today = await P.reviewPolicy(db, { book_id, policy_id: POLICY.id, actor: "u-owner", positions: book(81), at: NOW, now: day(1) });
  check("a limit accepted after the portfolio's date says so; one accepted by then does not", old.accepted_after_cutoff === true && old.accepted_at === NOW && today.accepted_after_cutoff === false, [old, today]);
}

console.log("what a review said on an earlier day");
{
  const { db, book_id } = await setup();
  const at = (known_at, now, more = {}) => P.reviewPolicy(db, { book_id, policy_id: POLICY.id, actor: "u-owner", positions: book(81), at: AT, known_at, now, ...more });
  const version = async (n, k, more) => { await P.proposeRevision(db, { book_id, actor: "u-owner", policy: { ...POLICY, ...more }, now: day(k) }); return accept(db, book_id, n, book(81), "u-reviewer", day(k)); };
  const say = (exception_id, to, k) => P.decideException(db, { exception_id, to, actor: "u-reviewer", reason: "Seen.", now: day(k) });
  const steps = [
    [0, () => version(1, 0)], [1, () => ask(db, book_id, { expires_at: day(12), now: day(1) })], [2, () => say("ex1", "approved", 2)], [4, () => say("ex1", "withdrawn", 4)],
    [5, () => ask(db, book_id, { exception_id: "ex2", expires_at: day(7), now: day(5) })], [6, () => say("ex2", "approved", 6)], [7, null], [8, () => version(2, 8, { effective_from: day(9), threshold: { percent: "90", op: "gt" } })],
    [10, () => version(3, 10, { effective_from: day(-30), threshold: { percent: "95", op: "gt" } })]];
  const then = [], done = [];
  for (const [k, step] of steps) { if (step) done.push(await step()); then.push([k, await review(db, book_id, book(81), day(k))]); }
  check("the days differ: waiting, excused, withdrawn, excused again, expired on its last instant, then a new limit", done.every((r) => r.ok) &&
    JSON.stringify(then.map(([, r]) => [r.policy_version, row(r).state, row(r).exception?.state ?? null])) === JSON.stringify([[1, "breach", null], [1, "breach", "proposed"], [1, "breach", "approved"], [1, "breach", null], [1, "breach", "proposed"], [1, "breach", "approved"], [1, "breach", "expired"], [1, "breach", "expired"], [3, "clear", null]]), [done, then.map(([, r]) => [r.policy_version, row(r)])]);
  const again = []; for (const [k, was] of then) again.push(JSON.stringify(await at(day(k), day(40))) === JSON.stringify(was));
  check("asked again a month later, every earlier day gives the same answer, whatever was decided since", again.every(Boolean), again);
  const between = await at(day(3), day(40));
  check("a day between two decisions has the state left by the first", row(between).excepted === true && row(between).exception.trace.length === 2 && between.known_at === day(3), row(between));
  const before = await at(AT, day(40)), odd = [];
  for (const k of [day(41), day(-2), "soon", 5, ""]) odd.push((await at(k, day(40))).reason);
  check("before any limit was accepted there was none; a day still to come, before the portfolio, or unreadable is refused", before.reason === "no_policy_in_force" && odd.every((r) => r === "invalid_known_at"), [before, odd]);
  const was = JSON.stringify(TABLES.map((t) => rows(db, t))); await at(day(2), day(40));
  check("asking changes nothing that is stored", JSON.stringify(TABLES.map((t) => rows(db, t))) === was);
}

console.log("one book never reads another, and holdings are not stored");
{
  const { db, book_id } = await setup();
  await setup("u-second", db);
  await P.proposeRevision(db, { book_id, actor: "u-owner", policy: POLICY, now: NOW });
  await accept(db, book_id, 1, book(81));
  await ask(db, book_id);
  const out = [await review(db, book_id, book(81), NOW, "u-second"), await review(db, "bk_u-second", book(81), NOW, "u-second"), await P.decideException(db, { exception_id: "ex1", to: "withdrawn", actor: "u-second", reason: "x", now: NOW }), await review(db, book_id, book(81), NOW, "u-client")];
  check("another owner gets the answer for a book that does not exist, and a client viewer is refused", out[0].reason === "not_found" && out[1].reason === "no_policy_in_force" && out[2].reason === "not_found" && out[3].reason === "role_not_permitted", out);
  const all = JSON.stringify(TABLES.map((t) => rows(db, t)));
  check("no position id or value is stored", !/"p1"|"p2"|8100|1900/.test(all) && !all.includes("issuer-y"), all.slice(0, 400));

  const read = (u) => SECTIONS.report_book_policies.read(db, u);
  const mine = await read("u-owner"), theirs = await read("u-second"), member = await read("u-analyst"), txt = JSON.stringify(mine);
  check("export: the owner gets each revision with its exceptions and history, and other members by role only",
    mine.length === 1 && mine[0].policy.owner === "you" && mine[0].accepted_by === "another member" && mine[0].exceptions[0].history[0].role === "analyst" && !/u-analyst|u-reviewer/.test(txt) && !theirs.length && !member.length, mine);
  check("export: the section names every table it reads", JSON.stringify(SECTIONS.report_book_policies.tables) === JSON.stringify(TABLES), SECTIONS.report_book_policies.tables);

  const foreign = await eraseAccountRiskData(db, "u-second");
  check("deletion: another owner's account leaves these rows alone", foreign.pro_policy_revisions === 0 && rows(db, "pro_policy_revisions").length === 1, foreign);
  const gone = await eraseAccountRiskData(db, "u-owner");
  check("deletion: the owner's policies, exceptions and history go with the book", gone.pro_policy_revisions === 1 && gone.pro_policy_exceptions === 1 && gone.pro_policy_exception_events === 1 && TABLES.every((t) => rows(db, t).length === 0), gone);
}

console.log(`${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
