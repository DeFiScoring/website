# X9 #829 — treasury calendar/annex reconciliation (S09)

Synthetic fixture evidence on main `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. No real payments, FX trades, access changes, or release.

Run `DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/risk-fx-treasury.mjs`.

Existing suite 18/18 on base. For the payroll fixture, 2,000 settled + 1,000 guaranteed = 3,000 spendable against 5,000 due, hence 2,000 short; 1,080 conditional and 500 late are not counted. Replacing the annex shortfall with zero, changing its rate-view label, duplicating both calendar and annex keys, or turning an unvalued null into zero must fail. In the expanded test, base accepted four invalid cases (19/23); version 2 refuses all of them (23/23) while correct rows still reconcile. A missing row hidden by a duplicate also remains rejected.

This is a bijective comparison of the given calendar and annex, not a validation that the upstream inputs or dates are admissible. FX rates are artificial; the restated fixture uses explicitly supplied later rates; the user-visible calendar, accessible design/review, and independent approval remain outside this change. The single-currency allocator baseline is unchanged. Full npm test was not run in the partial local checkout.
