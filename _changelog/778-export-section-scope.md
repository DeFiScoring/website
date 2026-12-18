## Unreleased — Pro report files carry only what the preview shows (#778, #743)

Behind the `pro_reports` flag, which stays off.

- CSV and JSON exports now follow the report's layout, as the print (PDF)
  copy already did. Before, a report built from the Blank, Lending stress or
  Exceptions-only template printed no holdings, but its CSV and JSON still
  listed every holding with its value, and so did the recipient copy.
- Anything the layout leaves out is named in all three files
  (`left_out_by_layout` in JSON and CSV, a line under the print header), so
  an empty list never reads as "nothing held".
- A new 80-case check renders every template, book state, audience and
  currency into PDF, CSV and JSON, and compares them row by row. Synthetic
  examples for each template are in `docs/validation/pro-reports-s35/`.
