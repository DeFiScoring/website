## Unreleased — Treasury and performance sections in Pro report exports (#783, #784)

These sections sit behind `pro_reports`, which stays off. Everything runs on simulated data, in the browser. Nothing is uploaded.

- A frozen treasury cash-coverage schedule (#783) or performance attribution bridge (#784) can now be added to a personal Pro report. It is printed, and exported as CSV and JSON, through the same local export as the rest of the report. Every bill amount, covered amount, shortfall range, bridge line and LP figure appears once, with its cutoffs, evidence, exclusions and section hash. A correction names the section it replaces.
- The time-weighted return keeps its exact value, for example 2/25, labelled "exactly +8%". It is never written in the money column.
- Fix: a report shown in another currency or unit no longer relabels attached figures in CSV. Attached rows keep their own currency at unit 1, and print says so. Before, a USD 80,000 row in a EUR, unit-1000 report read as 80 million EUR.
- Short numbers in attached print tables no longer wrap mid-value.
