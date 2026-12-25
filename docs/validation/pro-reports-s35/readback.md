# Export files read back with outside tools

`node scripts/validation/export-readback.mjs` writes real export files, prints each report page to PDF in Chromium, and
has `scripts/oracle/export_readback.py` read all four formats back. The reader uses the Python standard library and
`pdftotext`; it shares no code with the exporters. Synthetic reports only.

## Result, 25 December 2026

| Checked | Count | Differences |
|---|---|---|
| Personal reports, each as JSON, CSV, HTML and printed PDF | 80 | 0 |
| Figures equal in JSON and CSV, and printed the same in HTML and PDF | 144 | 0 |
| Missing figures that stay blank | 96 | 0 |
| Loan rows: loan-to-value, health factor, buffer | 48 | 0 |
| Notes: same in JSON and CSV; on paper, printed or counted as left out | 18 | 0 |
| Withheld reports with no figure in any format | 20 | 0 |
| Fields of one stored server record, in JSON, CSV, HTML and PDF | 20 | 0 |

Changing one digit in any one file is reported: tried with the CSV, HTML, PDF and JSON of a personal report and the CSV
and PDF of a stored record.

## Not covered

- PDF from Safari, Firefox or a physical printer.
- A signed copy: signing needs a key, which is an open owner decision.
- An export of real account data.
