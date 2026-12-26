# Investment mandate editor and limit review (Assurance X7, #827)

Module `worker/lib/risk/mandate.js` (`mandate/3`); test `test/risk-mandate.mjs`; prototype `prototype/risk-pro/mandate.html`.

- `validatePolicy` defines a typed policy: id, version, effective dates, owner, `scope.group_by` (issuer, custodian, oracle, bridge, market or asset), `denominator` (`portfolio_value` or `assessed_value`), `threshold {percent, op: gt|ge}`, severity, `override_expiry_days` and `required_review`. All are required.
- `importSession(csv, ctx)` reuses `portfolio-import.js` (#229). Bad units are row errors and duplicates are flagged. It supports edit, undo, cancel (nothing committed) and accept. Unknown identifiers and ticker-only rows come back as `unassessed` and are never dropped.
- `evaluatePolicy` compares the exact rational share against the threshold, so exactly 80% is clear under `>80%` and 80.04% breaches.
  - A holding without a price gives `indeterminate` (`missing_valuation`), never clear, under both denominators. Before `mandate/3`, `assessed_value` left it out of the total, so a group could read `clear` although that holding might take it over the limit.
  - One case is certain without the price. When every holding without a price is in the group that is already over its limit, the missing values can only raise the share. The group is a `breach` with reason `breach_whatever_the_missing_values`. It carries `known_share`, a lower bound, and no `share`.
  - A holding that cannot be assessed at all (`assessed: false`) is outside `assessed_value`, with or without a price. It is always listed in `unassessed`.
  - A holding with a known value and missing group classification contributes to the denominator. Its amount can make a group indeterminate (`unattributed_exposure`) if attributing it to that group would change the result. A group can remain clear or breached when both bounds support the same conclusion.
  - A position listed twice with the same terms counts once. One listed with different terms, or a negative or unreadable value, makes every group `indeterminate` and is listed in `unusable`. Whether debt should be netted is an owner decision (#230), so a negative value is not netted here.
  - An unreadable cutoff returns `invalid_cutoff` without a group decision.
  - Each decision carries its policy version.
- `dryRun(current, proposed, frozen)` shows the changes before acceptance (`accepted:false`). A change in grouping keeps both dimensions separate, even when their display labels match.
- `withExceptions` marks a breach `excepted`, and the state stays `breach`. The exception must meet all of these:
  - it names the same `policy_id` and `policy_version`;
  - it is approved, assigned to someone and not expired (it expires at `expires_at`, not after it);
  - its trace holds an `approved` entry whose `role` is the policy's `required_review`, dated by the check time;
  - it expires within `override_expiry_days` of that approval.

  Otherwise `exception.reason` says which rule failed. An unexpired rejection of the same breach overrides an approval. The order of the list never matters. Assignment, expiry and trace are kept.
- `exportDecisionPair(original, revised, evidence)` exports both evaluation bases, decision states, known and bounded shares, reasons and evidence. A decision outside one revision's grouping has a null state on that side. The export keeps the original and revised exception assignments and review traces.

The synthetic prototype uses the same engine for its draft comparison and CSV review. Both policies use the same frozen positions and cutoff. Edits require a fresh comparison before the user can download or attach the paired decisions. The local report keeps the attached comparison as rendered when the user added it. The download includes the policies, frozen exposure and evidence IDs. Keeping a revision marks the local draft as pending review.

## Stored policies and exceptions

Module `worker/lib/pro/policies.js` over migration 0085; test `test/pro-policies.mjs`. It belongs to a client book ([reports-v2.md](reports-v2.md)) and uses that book's roles. No route calls it yet, and client books are off.

| Table | Holds |
| --- | --- |
| `pro_policy_revisions` | One row for each policy version. The text never changes. Acceptance is recorded once. |
| `pro_policy_exceptions` | One row for each request to excuse a breach: the group, the person assigned, the expiry, the evidence ids and the state. |
| `pro_policy_exception_events` | The review trace, append-only: who, in which role, why and when. |

- **Putting a policy in force.** An owner or analyst proposes a revision. A reviewer who did not propose it runs the dry run and accepts it by naming that dry run's digest. A different portfolio or a new policy in force gives a different answer, and the acceptance is refused. So is a policy whose named owner has lost access to the book since it was proposed. Of two revisions proposed from the same version, only one can be accepted.
- **`required_review` must be `reviewer`.** That is the only role in a book that reviews. A policy that names another review is refused, because no exception to it could ever be approved.
- **Start and end dates.** An accepted version applies from `effective_from`. Until then the version before it stays in force, with its exceptions, and `next` names the one to come. From its start, the newest accepted version replaces every older one, including one that had not started. When it reaches `effective_to`, no older version comes back: the answer is `no_policy_in_force`, never a clear result. A version may start before it was accepted. A review then carries `accepted_after_cutoff: true` with `accepted_at`: that limit was not the one in force on the portfolio's date.
- **Which date decides.** A review uses the version that applied on the portfolio's own date `at`. A request or an approval uses the version in force now. A portfolio dated before that version started cannot support a request, and gets `portfolio_outside_policy_dates`.
- **Dry run of a later start.** The version is tested as of its start against the one it would replace, on the portfolio given. `tested_as_of` names that date.
- **Requesting an exception.** The policy in force must show a breach for that group on the portfolio passed in. A clear or indeterminate result has nothing to excuse. The person assigned must have access to the book, and the expiry must be within `override_expiry_days`.
- **Deciding.** A reviewer who did not ask for it approves or rejects, with a reason. A rejection is final and stands until its own expiry, also against a second request that was approved. An approval can be withdrawn. A withdrawn exception stays in the history and is no longer shown beside the breach.
- **A new policy version drops the exceptions of the old one.** They stay in the history.
- **What is not stored:** positions and their values. Only the digest of the frozen portfolio is kept. The group in an exception is stored, because a reviewer must be able to read it.
- **Account export and deletion.** The owner's export holds the policies, exceptions and history, with other members named by role only. Deleting the account deletes them with the book.

### Holdings from a stored portfolio run

`worker/lib/pro/policy-holdings.js` turns one stored look-through run (#230) into the positions a limit is tested on; test `test/portfolio-policy-qualification.mjs`. The caller reads the run as the portfolio's owner first. No route calls it yet.

- **One row for each look-through leg.** A wrapped or bridged holding counts once, under what it stands for. The same run always gives the same positions digest, so a stored decision can be rebuilt from the run's id. Name `basis.lookthrough_id` and `basis.price_snapshot_id` in the exception's `evidence_ids`.
- **No value** for a holding that was not read, has no price or has an old price: the limit is then `indeterminate`. `unknown` lists each one with the reason.
- **What cannot be looked through** keeps its value and is `assessed: false`.
- **Groups.** `asset`, `issuer`, `custodian` and `bridge` come from the run. One that is not recorded is left out, so both bounds are tested. `oracle` and `market` are not in a run, and those limits are refused with `group_not_recorded_in_run`.
- **Bridges.** A holding known to use no bridge is in the group `not_bridged`: part of the total, and never tested as a bridge. A holding behind two bridges, or behind one that is not recorded, names no group.

A book with one member cannot put a policy in force, because it has no reviewer. Whether an owner working alone may do so is an owner decision.
