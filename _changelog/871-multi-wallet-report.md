## Unreleased — Finish the frozen multi-wallet personal report (#871)

A personal report keeps its wallet aliases, which accounts are included,
excluded or unread, each loan's own health factor and the wallets behind each
trade. The same revision opens again and exports as PDF, CSV and JSON. Notes
marked private stay out of printed output.

A previously accepted explanation can be added or removed without changing a
figure or starting a new charge. Its permission is checked again before export.

A withheld report no longer prints notes, because a note can quote a figure that
was withheld. Loan tables are readable on a phone.

PDF, CSV and JSON now reconcile line by line:

- Each holding names its wallet in all three files. The CSV gains an `account`
  column at the end, and the reasons a report is incomplete.
- Amounts shown in another currency or unit are converted first and rounded
  once, so totals add up in every currency. A CSV value is always the full
  amount: it is no longer labelled "1000" when the page shows thousands.
- A wallet that could not be read shows no value for holdings or debt, not zero.
- When a value is hidden from a recipient, the totals that would reveal it are
  hidden as well.
- A report is refused, with the reason on screen, when its input repeats a
  holding, has negative debt or an impossible threshold or shock, or tests a
  wallet it does not hold. An exchange rate of zero is refused too.
- In a period comparison, a larger loan no longer counts as growth.

An accepted explanation is now marked as AI-generated text in the preview, PDF,
CSV and JSON, apart from the author's own notes. An explanation that contains
an EVM, base58 or bech32 wallet address is left out. The page says why beside
the checkbox and after an export, and the report says why too. A report with
loans but no stress scenarios says so instead of "No lending positions".
