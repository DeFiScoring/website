## Unreleased — Plan comparison and account states for Pro reports (#817)

Behind `pro_reports` and `pro_shell`, both off. Synthetic billing records only. No checkout, no price change, no billing call.

- On the pricing page and the workspace Plan tab you can compare any two plans
  side by side. The comparison fits a 320 px screen with no scrolling and no
  word split across lines. It comes from the same capability rules as the
  full table, the New report button and the server check.
- The account panel now shows renewal (renews, ends after a cancelled renewal,
  ended), restoration after a lapse, an expiring trial, and seats (in use,
  full, over, unknown). Seats never decide whether you can make your own
  report.
- Assistant (AI) usage has its own line, apart from the report entitlement.
  Reports never use AI. Usage beyond the allowance shows its cost as unknown,
  not zero, until a unit price is on record.
- A missing or unreadable plan record is shown as Unknown and no longer throws.
  New report work pauses. Local files stay available.
