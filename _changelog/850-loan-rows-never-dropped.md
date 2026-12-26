## Unreleased — A repeated or incomplete loan row no longer hides a loan, and split trades add up (#850, #849)

- Two rows with the same claim id used to keep the first and drop the second.
  If the dropped row was a debt, a breached loan could read "no debt" with
  complete coverage. Now rows that agree count once, and rows that disagree
  make every loan they name `unknown`. The order of the rows no longer matters.
- A row with no claim id, side, scope or market name also makes its loan
  `unknown`. Before, it could be dropped or added to another loan.
- A price shock on a wrapped token now reaches the loan when the claim was
  first listed under the underlying token.
- The result lists `conflicting_claims` and `unidentified` rows. The offline
  file uses the same rows as the calculation.
- The financial invariant LH-08 (#1114) required the first row to win. It now
  requires the rule above, and two more code mutations test it.
- A trade split over several pools is now one trade with its exact totals. A
  refund of unspent input comes off what was given. Both used to be
  quarantined.
- A route whose only step is between two of the member's own wallets is no
  longer shown as a trade. It is quarantined with its receipts.
- A repayment or supply that someone else makes for a member counts what
  arrived, after any transfer fee. A supply is labelled a deposit, not a
  repayment.
- A health factor just below 1 no longer shows as 1.00. The alerts page, score
  text, loan figures, stress results and Pro reports now show it below 1 (for
  example 0.99), because the loan can already be liquidated. A loan that is
  short by less than half a cent shows a deficit of 0.01, not 0.00.
- The loan figures and the Pro report now round a tie the same way.
