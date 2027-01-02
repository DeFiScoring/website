## Unreleased — Protocol dossiers show price sources, readings and contracts (#813)

Sample data only, behind `pro_shell`, which stays off.

- The sample dossier covers four kinds of protocol: lending, exchange pool,
  staking and vault.
- Each risk dimension shows its dated evidence. Sources that differ give no
  value. A dimension without evidence says so.
- A Contracts tab lists the contracts and who can change them. "Checked and
  absent", "not assessed" and "sources disagree" read differently.
- Any entry of the control timeline can be chosen to see which positions in a
  book you can open it touches. Before, one fixed event was shown.
- The report section carries the same facts.
- Two price sources, versions or parameter values from the same date are shown
  as a dispute, and none counts. The same holds for all four liquidity figures.
- A parameter belongs to its market. A record from after the dossier's date is
  left out, and one without a date proves nothing.
