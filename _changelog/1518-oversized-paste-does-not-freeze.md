## Unreleased — Portfolio import refuses an oversized paste at once instead of freezing the page (#1518)

- Text over 512 KB, or CSV over 5,000 rows, is refused before it reaches the
  box. In the newest Chromium such a paste could freeze the page for many
  seconds. The limits themselves are unchanged.
- A paste of JSON is checked by size only.
