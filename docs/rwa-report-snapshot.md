# RWA report snapshot — `schema_version: "rwa-report/1"`

Owner: #120 · module: `assets/js/rwa-report-snapshot.js` · statuses: `docs/data-status.md` (`status_version "1"`)

Every RWA export format — the on-page summary, PDF, CSV and JSON — is rendered
from one snapshot object by pure functions (`toHtmlSummary`, `toPdfModel`,
`toCsv`, `toJson`). Nothing reads module markup. `test/rwa-report-snapshot.mjs`
renders all four from the same fixtures and compares them field by field.

## How data gets in

Modules publish results as data; they are never scraped:

```js
window.DefiRwaReport.publishModule("custodyPor", {
  status: "observed",          // #119 vocabulary
  value: 742,                  // 300–850, required for observed / stale / partial
  as_of: "2026-11-30",         // date the figure describes
  source: "curated-dossier",
  model_version: "custody-1",
  coverage: 1,
  reason: null,                // required when status is not observed
});
window.DefiRwaReport.publishHoldings({
  status: "observed",          // or observed_zero (scan found nothing), unavailable (scan failed)
  as_of: "…", source: "wallet-scan",
  rows: [{ asset: "BUIDL", issuer: "BlackRock / Securitize", value_usd: null }], // null → unpriced
});
```

Module keys: `assetRisk`, `issuerDueDiligence`, `legalCompliance`,
`custodyPor`, `oracleIntegrity`, `liquidityRedemption`, `yieldRiskAdjusted`,
`portfolioAggregate`. A module that has not published is `unavailable`
(`module_not_reported`); a value outside 300–850 or a status outside the
vocabulary is `unavailable` (`invalid_value` / `invalid_status`).

A module that rates a wallet names it in `wallet` (`null` for none). A result
that names another wallet than the one the page describes is neither used nor
counted as reported.

## On the page

`/dashboard/audit-toolkit/` ("RWA research export") shows the snapshot as a
summary above the buttons, and makes the files from the same object.
`assets/js/rwa-audit-toolkit.js` decides what it can offer:

| The page says | When | Main button |
|---|---|---|
| Getting the export ready | The session, the wallet or a module has not answered yet. | Disabled. |
| Ready to export | A module has a score, or the wallet holds a tracked token. | "Download PDF, CSV and JSON", primary. |
| Nothing to export yet | No module has a score, and no tracked token was found or the wallet could not be read. | "Download files without results", secondary. |
| Sample export | The visitor is signed out. | "Download sample files", secondary. The main action is "Sign in". |
| Nothing to export yet | No wallet is linked, or the visitor signed out while a wallet was shown. | No buttons. The action is "Link a wallet" or "Sign in". |
| Export not available | The account could not be checked, or a script of the page did not load. | No buttons. |

Getting ready ends when every module has reported, or six seconds after the
page learned which wallet it describes. A module that has not reported by then
is listed as "No answer yet". While the wallet itself is still being read the
page waits for that read, which has its own time limits, for 65 seconds at most.

## Shape

```json
{
  "schema_version": "rwa-report/1",
  "status_version": "1",
  "generated_at": "2026-12-09T12:00:00.000Z",
  "status": "observed | partial | unavailable | demo",
  "subject": { "kind": "wallet | demo", "wallet": "0x… | null", "label": "0x0000…0001 | Sample portfolio (demo)" },
  "currency": "USD",
  "watermark": "null, or the SAMPLE DATA line for demo",
  "holdings": {
    "status": "observed | observed_zero | unavailable | demo",
    "as_of": "…", "source": "…", "reason": "…",
    "total_usd": "number | null", "total_status": "observed | observed_zero | partial | unavailable | demo",
    "priced_count": 0, "unpriced_count": 0,
    "rows": [{ "asset": "…", "issuer": "…", "value_usd": "number | null", "share_pct": "number | null",
               "chain": "…", "contract": "0x… | null", "quantity_raw": "base units as a decimal string | null", "amount": "tokens as a number | null",
               "status": "observed | observed_zero | stale | unpriced | demo", "as_of": "…", "source": "…", "reason": "…" }]
  },
  "modules": { "<key>": { "key": "…", "label": "…", "status": "…", "value": "number | null", "unit": "score_300_850",
                           "as_of": "…", "source": "…", "model_version": "…", "coverage": "number | null", "reason": "…" } },
  "composite": { "status": "observed | partial | insufficient", "value": "number | null", "grade": "…", "tier": "…",
                 "included": 7, "of": 8, "included_modules": ["…"], "rule": "mean of modules with status observed",
                 "model_version": "rwa-composite-1", "reason": "…" },
  "methodology": "…"
}
```

## Rules

- **Which wallet.** The one the page describes, `DefiWallet.pageWallet()`: signed in, the account's; an address another script left counts only for a visitor who is signed out. Holdings published for a different wallet are not used (`holdings_not_reported`).
- **Words for people, codes for programs.** The page and the PDF print a status as its label in `docs/state-vocabulary.md` ("Rating withheld"), or as what a known reason means ("No dated record"). A part has the name of its page in the menu (`_data/nav.yml`), and a figure has one name on the page and in the PDF ("RWA value in USD", "Overall score"). JSON keeps `label` and the keys. JSON and CSV keep `status` and `reason`. The rows of the on-page summary carry the codes in `data-status`, `data-source`, `data-model` and `data-as-of`.
- **No wallet → demo.** Sample rows, `subject.kind: "demo"`, `wallet: null`,
  watermark in every format, never logged as an export event. Rows a module
  publishes are ignored in demo.
- **Wallet known, scan found nothing → `observed_zero`:** an empty report
  with total 0, not a sample.
- **Wallet known, scan did not report / failed → `unavailable`:** no rows,
  total "Not available".
- **Unpriced** rows are listed, have no share, are excluded from `total_usd`,
  and `unpriced_count` is reported next to the total (`total_status: partial`).
  When no row has a price, the page and the PDF print "Not available" for the
  total, not $0.
- **Amounts.** `amount` is the quantity in tokens as the scan reported it, null where it did not know the decimals. The page and the PDF round it for reading, and never print 0 for something that is held. `quantity_raw` stays the exact figure.
- **Composite** = floor of the mean of modules with status `observed`; states
  `included` of `of`. With none observed it is withheld (`insufficient`).
- **Event hook** (`window.logMarketEvent`, undefined today): only for a wallet
  subject; carries statuses; `total_usd` only when the total is observed.
- Values are USD; `currency` says so. FX conversion is out of scope (#73).

Removing, renaming or reordering a field is a schema change: bump
`schema_version` and note it in `CHANGELOG.md`. A new optional field at the end
of a row (`amount`) is not one: a reader of the older shape still finds every
field where it was.
