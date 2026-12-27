## Unreleased — Cash by deadline in several currencies, as a report section (#1788, #829)

- A Pro report can hold an annex with bills in several currencies. For each it states what is settled, guaranteed by the deadline, conditional, restricted, late and unknown, with the rate, its date and version, and the fee.
- Original and restated rates stand side by side. Nothing is added up across currencies, and a bill with an amount that cannot be valued has no shortfall.
- PDF, CSV and JSON come from one frozen, hashed section, and a check compares every figure in the three.
- No screen or route makes the annex yet.
