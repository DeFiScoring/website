# Investment mandate editor and limit review (Assurance X7, #827)

Module `worker/lib/risk/mandate.js` (`mandate/2`); test `test/risk-mandate.mjs`; prototype `prototype/risk-pro/mandate.html`.

- `validatePolicy` defines a typed policy: id, version, effective dates, owner, `scope.group_by` (issuer, custodian, oracle, bridge, market or asset), `denominator` (`portfolio_value` or `assessed_value`), `threshold {percent, op: gt|ge}`, severity, `override_expiry_days` and `required_review`. All are required.
- `importSession(csv, ctx)` reuses `portfolio-import.js` (#229). Bad units are row errors and duplicates are flagged. It supports edit, undo, cancel (nothing committed) and accept. Unknown identifiers and ticker-only rows come back as `unassessed` and are never dropped.
- `evaluatePolicy` compares the exact rational share against the threshold, so exactly 80% is clear under `>80%` and 80.04% breaches.
  - A missing valuation under `portfolio_value` gives `indeterminate` (`missing_valuation`), never clear. The `assessed_value` denominator changes the result explicitly.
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
