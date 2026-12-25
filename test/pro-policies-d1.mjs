// Reviewers who act at the same moment, on workerd's own D1 (#827, migration
// 0085): several revisions accepted at once, one exception decided at once, and
// access removed meanwhile. test/pro-policies.mjs covers each rule on the shim.
//
// Synthetic ids and holdings only. Run: node test/pro-policies-d1.mjs
import { localD1, checker, seeded, uneven } from "./lib/local-d1.mjs";
import * as B from "../worker/lib/pro/books.js";
import * as P from "../worker/lib/pro/policies.js";

const { check, done } = checker(), { db: raw, close } = await localD1("pro-policies-d1"), rnd = seeded(827), db = uneven(raw, seeded(7));
const all = async (sql, ...v) => (await db.prepare(sql).bind(...v).all()).results;
const T0 = Date.parse("2026-12-10T12:00:00.000Z"), day = (n) => new Date(T0 + n * 864e5).toISOString(), NOW = day(0), AT = day(-1);
const positions = [{ position_id: "p1", value: "8100", assessed: true, groups: { issuer: "x" } }, { position_id: "p2", value: "1900", assessed: true, groups: { issuer: "y" } }];
const policy = (percent) => ({ id: "limit", effective_from: day(-30), effective_to: null, owner: "o", scope: { group_by: "issuer" }, denominator: "portfolio_value", threshold: { percent, op: "gt" },
  severity: "breach", override_expiry_days: 30, required_review: "reviewer" });

const ROUNDS = 25, bad = [], tally = { lost: 0, approved: 0, refused: 0 };
for (let n = 0; n < ROUNDS; n++) {
  const book_id = "bk" + n, q = { book_id, policy_id: "limit", positions, at: AT, now: NOW };
  await B.createBook(db, { book_id, org_id: "o" + n, owner_user_id: "o", kind: "client", client_alias: "Alias", purpose: "client_review", now: NOW });
  for (const [user_id, role] of [["a", "analyst"], ["r1", "reviewer"], ["r2", "reviewer"]]) await B.grantMandate(db, { mandate_id: `${book_id}_${user_id}`, book_id, user_id, role, purpose: "client_review", expires_at: day(300), now: NOW });
  const accept = async (version, actor) => { const seen = await P.previewRevision(db, { ...q, version, actor }); return seen.ok ? P.acceptRevision(db, { ...q, version, actor, dry_run_digest: seen.dry_run_digest }) : seen; };
  await P.proposeRevision(db, { book_id, actor: "o", policy: policy("80"), now: NOW }); await accept(1, "r1");
  for (const pc of ["70", "75", "79"]) await P.proposeRevision(db, { book_id, actor: "a", policy: policy(pc), now: NOW });
  db.on = true;
  const took = await Promise.all([accept(2, "r1"), accept(3, "r2"), accept(4, rnd(2) ? "r1" : "r2"), accept(2, "r2")]);
  db.on = false;
  const stored = await all("SELECT version, based_on FROM pro_policy_revisions WHERE book_id = ? AND accepted_at IS NOT NULL ORDER BY version", book_id);
  tally.lost += took.filter((r) => !r.ok).length;

  const ex = "ex" + n;
  await P.requestException(db, { ...q, exception_id: ex, group_key: "x", actor: "a", assigned_to: "o", expires_at: day(10), reason: "r" });
  db.on = true;
  const decided = await Promise.all([["approved", "r1"], ["approved", "r2"], rnd(2) ? ["rejected", "r2"] : ["withdrawn", "a"]].map(([to, actor]) => P.decideException(db, { exception_id: ex, to, actor, reason: "r", expected_version: 1, now: NOW }))
    .concat(rnd(2) ? [B.removeMember(db, { book_id, user_id: "r1", now: NOW })] : []));
  db.on = false;
  const row = (await all("SELECT state, row_version FROM pro_policy_exceptions WHERE exception_id = ?", ex))[0], trace = await all("SELECT row_version, action FROM pro_policy_exception_events WHERE exception_id = ? ORDER BY row_version", ex);
  const won = decided.filter((r) => r?.ok && r.exception_id === ex);
  if (row.state === "approved") tally.approved++; else tally.refused++;
  const shown = (await P.reviewPolicy(db, { ...q, actor: "o" })).decisions?.find((d) => d.key === "x");
  if (took.filter((r) => r.ok).length !== 1 || stored.length !== 2 || stored[1].based_on !== 1 || won.length !== 1 || row.state !== won[0].state || row.row_version !== 2
    || trace.length !== 2 || trace[1].action !== row.state || shown?.state !== "breach" || !!shown.excepted !== (row.state === "approved")) bad.push({ n, took, stored, decided, row, trace, shown });
}
check(`${ROUNDS} rounds: of four acceptances at once one wins, of several decisions one wins, and the breach stays shown`, !bad.length, bad[0]);
check(`the rounds reached both outcomes: ${JSON.stringify(tally)}`, tally.lost === ROUNDS * 3 && tally.approved > 0 && tally.refused > 0, tally);
await close();
process.exit(done());
