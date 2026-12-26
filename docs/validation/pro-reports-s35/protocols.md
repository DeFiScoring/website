# Checks that need a person: Pro reports

Automated checks cannot stand in for a real phone, a screen reader, a printer or an independent reader. Each section
below is a script for one person and one sitting. **None of them has been performed.** Fill in a row only from what was
seen, and write the device class and versions, never a person's name or account.

Use a build of a named commit with `pro_shell` and `pro_reports` on, and the sample book only. The general rules for
manual passes are in `docs/accessibility-manual-pass.md`.

The sample figures to look for: health factor **1.2500** and buffer **2000.00 USD** today; **1.0625** and **500.00 USD**
after a 15% fall; coverage **3 of 5 assessed**.

## A. Real phone (30 minutes)

One iPhone with Safari and one Android phone with Chrome.

| Step | Expected |
|---|---|
| 1. Open Reports, choose "Lending stress" | "Preview report" is visible without scrolling |
| 2. Preview | "Exceptions-only report"; the figures above; every table row is a card with its column names |
| 3. Turn the phone sideways, then set the largest text size | No sideways scrolling of the page; no cut words |
| 4. Save, close the browser, open it again | The report is listed and opens as it was |
| 5. Export PDF, CSV and JSON, then open each in another app | Three files, the same figures |
| 6. Cancel the print or share sheet | The draft is still there; nothing says "delivered" |
| 7. Flight mode, then repeat 2 and 5 | Works: the report never leaves the phone |
| 8. Press Back from an open report | The library, not another page |

## B. Screen reader (45 minutes)

VoiceOver with Safari on iPhone, and NVDA with Firefox on Windows.

| Step | Expected |
|---|---|
| 1. Read the headings | One main heading; library, settings and preview each have one |
| 2. Move a section with the keyboard (Alt and an arrow) | The new place is announced and focus stays on the section |
| 3. Read the loan table in the preview, on a wide and on a narrow screen | Each figure is read with its column name |
| 4. Choose "Preview as recipient" | No private note or restricted quantity is read out, including in labels |
| 5. Discard a draft | The question is announced; Enter keeps the draft |
| 6. On a Free account, reach a template button | The reason it is off is announced |

Pay attention to step 3 on a narrow screen: the cards are made with styling, and some screen readers may stop treating
them as a table. If a figure is read without its column name, record it as a failure.

## C. Paper (15 minutes)

One A4 and one Letter printer, from Chrome and from Safari or Firefox.

| Step | Expected |
|---|---|
| 1. Print a "Personal risk review" of the sample book | All text inside the margins; no word or figure cut in two |
| 2. Look at each page foot | No table heading alone at the bottom; headings repeat on the next page |
| 3. Print in black and white | Every status can be read without color |
| 4. Compare with the CSV | Same figures. The page says how many private notes were left out |

## D. Independent review (half a day)

For a person who did not build this and is not an AI.

1. Receive the exported files of six sample reports and the sample book's inputs, not the code or the expected answers.
2. Work out by hand each loan's loan-to-value, health factor and buffer, and each subtotal's coverage.
3. Write the answers down and date them **before** opening the project's own results.
4. Compare. List every difference, however small, and whether it changes a conclusion.
5. State what was not checked, and any interest in the outcome. A reviewer with one steps aside.

Only a signed, dated result from that person counts. A blank sheet stays "not performed".

## Record

| Date | Section | Build | Device class and versions | Result | Differences |
|---|---|---|---|---|---|
| | A | | | not performed | |
| | B | | | not performed | |
| | C | | | not performed | |
| | D | | | not performed | |
