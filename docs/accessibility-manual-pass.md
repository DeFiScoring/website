# Manual device and assistive-technology pass (#140)

Automated checks (Playwright, device emulation) cannot stand in for a real
device or a real screen reader. This file is the protocol for the manual
pass and the record of each one performed. A row is filled in only from an
observation made on the named hardware and software. Anything not yet done
stays **not performed** and is a closure blocker for #140.

No personal data: record the device class and software versions, never a
person's name, account or device identifier.

## Scope

The public research slice on a candidate build (a preview of a named commit,
or a local `_site` served by `node test/workerd-flow.cjs`'s Worker), with the
demo fixtures:

| Key | Page | URL |
|---|---|---|
| index | asset index | `/research/` |
| filter | filtered, sorted index | `/research/?cohort=fungible&as_of=2026-11-24&sort=-severity` |
| asset | asset detail | `/research/asset/?id=ast_fp05emyvch71mfxpj2jb5t1hfy&as_of=2026-12-01` |
| compare | comparison | `/research/compare/?ids=ast_fp05emyvch71mfxpj2jb5t1hfy,ast_ervv4jzx144rxjr0q3jy8cns3s` |
| snapshot | superseded snapshot | `/research/asset/?id=ast_fp05emyvch71mfxpj2jb5t1hfy&as_of=2026-11-24` |
| unknown | unknown identifier | `/research/asset/?id=ast_000000000000000000000000zz` |
| dialog | onboarding dialog and mobile drawer | `/dashboard/` (signed out) |

## Configurations

Each configuration is one full pass of the checks below.

| ID | Device class | OS | Browser | Assistive technology |
|---|---|---|---|---|
| D1 | desktop | Windows (current) | Firefox (current) | NVDA (current) |
| D2 | desktop | macOS (current) | Safari (current) | VoiceOver |
| M1 | phone, touch | iOS (current) | Safari | VoiceOver |
| M2 | phone, touch | Android (current) | Chrome | TalkBack |
| Z1 | desktop | any | any | browser zoom 200% and 400%, OS text size at maximum |

## Checks

For each configuration, on each page in scope unless the check names one.

1. **Reading order.** Read the page from the top with the screen reader's
   reading command. Record whether headings, tables and controls come in
   the visual order, and the heading level of each heading announced.
2. **Headings and landmarks.** Use the headings list or rotor: one top-level
   heading, no skipped levels, the main landmark present.
3. **Focus after navigation.** Follow a link from the index to an asset by
   keyboard (or swipe and double tap). Record where focus and the reading
   cursor land. Repeat with Back: does the reader land near the row they
   left (#139, #136)?
4. **Deep links.** Open each URL in the scope table cold (new tab), reload
   it, then go back and forward. Record whether the same view is restored
   and what is announced. On `unknown`, record the words announced (see the
   known deviation linked to #80).
5. **Export.** On `asset`, activate "Export JSON" and "Export CSV" by
   keyboard or assistive gesture. Record whether a file is saved, its name,
   whether it opens, and what is announced.
6. **Dialogs and drawer.** On `dialog`, open and close the onboarding dialog
   and, at phone width, the navigation drawer. Record where focus goes on
   open, whether it stays inside, whether Escape (or the AT's dismiss
   gesture) closes it, and where focus returns.
7. **Live announcements.** Trigger and record what is heard for: the compare
   tray count, "Try again" on an unavailable state, an export completing,
   and a refusal on a signed-in feature (S06 hand-off on #140).
8. **Tables and chart fallbacks.** Navigate the ranking table and an opened
   "View data" table with table commands. Record whether headers are
   announced with each cell.
9. **Target size and zoom (M1, M2, Z1).** Record any control that cannot be
   activated by touch without hitting a neighbour, any content cut off or
   overlapping at 200% and 400%, and any text that does not grow with the OS
   text size (S06 hand-off: research text is sized in px).

## Result template

Copy one block per configuration into the **Results** section.

```
### <ID> · <YYYY-MM-DD> · candidate <commit sha> (build digest <run: line site_digest>)
Device class: … · OS: … <version> · Browser: … <version> · AT: … <version>
| Check | Page(s) | Result (pass / fail / not performed) | Observation (what was heard or seen) | Issue |
|---|---|---|---|---|
| 1 Reading order | … | … | … | … |
| … | | | | |
```

A **fail** is filed against the acceptance criterion it breaks (#139, #140 or
the page's own issue). Keyboard access, focus visibility, target size,
contrast, reflow or text alternatives on the public slice must be fixed or
carry a dated exception approved by product before #140 closes.

## Results

| Configuration | Status | Date | Candidate |
|---|---|---|---|
| D1 Windows · Firefox · NVDA | **not performed** | — | — |
| D2 macOS · Safari · VoiceOver | **not performed** | — | — |
| M1 iOS · Safari · VoiceOver | **not performed** | — | — |
| M2 Android · Chrome · TalkBack | **not performed** | — | — |
| Z1 zoom and OS text size | **not performed** | — | — |

Closure blockers for #140 while any row above reads **not performed**: the
manual pass needs real hardware and assistive technology, which an
automated session does not have. Emulated results (Playwright at 390×844,
640×400, `pointer: coarse`) are recorded by `test/acceptance/browser-matrix.cjs`
and the `*-a11y.cjs` suites, and are not entered here.
