# Export files read back with outside tools

`node scripts/validation/export-readback.mjs` writes real export files, prints each report page to PDF in Chromium, and
has `scripts/oracle/export_readback.py` read all four formats back. The reader uses the Python standard library,
`pdftotext` and, when installed, `pypdf`; it shares no code with the exporters. Synthetic reports only.

## Result, 26 December 2026

| Checked | Count | Differences |
|---|---|---|
| Personal reports, each as JSON, CSV, HTML and printed PDF | 160 | 0 |
| Figures equal in JSON and CSV, and printed the same in HTML and PDF | 528 | 0 |
| Asset, chain, status and reason: same in CSV, and whole in HTML and PDF | 2,432 | 0 |
| Missing figures that stay blank | 272 | 0 |
| Loan rows: loan-to-value, health factor, buffer | 96 | 0 |
| Notes: same in JSON and CSV; on paper, printed or counted as left out | 36 | 0 |
| Withheld reports with no figure in any format | 40 | 0 |
| Fields of one stored server record, in JSON, CSV, HTML and PDF | 20 | 0 |

Half of the reports hold a book with a 77-character symbol, a 24-character figure, Greek letters, and names that look
like formulas or markup.

**Two PDF readers disagreed at first.** `pdftotext` read every figure; `pypdf` and `pdfplumber` read some digits, hyphens
and colons as unknown characters. The print style asked for alternate digits, which some fonts store in the PDF under
private codes. Print no longer asks for them, and every PDF reader now returns the same figures.

Changing one digit in any one file is reported: tried with the CSV, HTML, PDF and JSON of a personal report and the CSV
and PDF of a stored record.

## Not covered

- PDF from Safari, Firefox or a physical printer.
- A signed copy: signing needs a key, which is an open owner decision.
- An export of real account data.
