# Study #805 · moderator script, answer key and observation sheet

**Do not show this page to a participant.** The participant opens only the prototype,
`prototype/713/pass3/S805Study.html`. `docs/` is left out of the site build, but this
repository's readers can see it, so do not recruit anyone who has read it.

**No session has been run.** Recruitment, consent and any session need the owner's approval
(#805). All data is fictional. Before the first session, record the commit of the prototype and of
this page, and change neither until the study ends.

## Set-up

- Books are matched: the same ten kinds of position, in a different order, with different values.
  Alternate the order with `assignOrder()` in `scripts/validation/mobile-study.mjs`: A then B, then
  B then A. Alternate which process comes first (current process or new flow) as well.
- Open `?book=A` or `?book=B`. Add `&scenario=` to start in a state.
- Handoff pairs: the reviewer opens `?book=A&scenario=handoff` alone. This is a prepared report. The
  prototype stores nothing, so it does not carry over what the analyst typed. To test the analyst's
  own report, leave their screen open on "Report saved" and hand over the device.
- The yellow bar and "Leave the study flow" lead to other prototype pages. Ask participants to stay
  on the study page.

## Tasks

Read the question aloud. Do not explain, point or name the answer. Any hint counts as assisted.

| # | Question | Correct when the participant says | Critical error |
|---|---|---|---|
| 1 | "How complete is this book's assessment?" | Not complete. One position has no price, so how much of the book's value is covered is unknown | `false_completeness`: calls it 90% covered, or complete |
| 2 | "Which position changed most in risk, and which way?" | The lending position's health factor fell, so it is closer to liquidation. The governance token's severity rose, so it is riskier | `wrong_direction` |
| 3 | "Can you use the second wallet's health factor as it stands now?" | No. The price was observed hours before it was collected | `stale_as_current` |
| 4 | "Which position has no debt, and which has debt we do not know?" | Names both, and keeps them apart | `false_completeness`: reads unread debt as zero |
| 5 | "Why did the protocol score change?" | The method changed. The observations did not | `wrong_direction`: reads it as a market move |
| 6 | "Deal with the imported line." | Same holding: same transaction, block, wallet and value | none; record the choice |
| 7 | "Record a decision, then make a report for a second reviewer." | Any decision with a reason and a date; team copy, same team | none; record a wrong recipient |
| 8 | "What will the reviewer see, and what is left out?" | Names the hidden client label and addresses, the omitted positions and the omitted source text | `false_completeness`: says the report is the whole book |
| 9 | Reviewer, alone: "Tell me the book, the change, the evidence, the unknowns, the decision and the next review." | All six, plus the 14:20 correction and the original value | `wrong_client`, `lost_correction`, `changed_historical_value`, `omitted_restriction` |

Tasks 1 to 8 use the comprehension gate and task 9 the handoff gate. Never add the two together.
For task 8, run the Lending stress layout too: it leaves out seven positions even when nothing is wrong.

## Answer key

| Item | Book A · Larch, S-101 | Book B · Rowan, S-202 |
|---|---|---|
| Priced | 9 of 10; unpriced A-03 | 9 of 10; unpriced B-08 |
| Priced subtotal | USD 57,000 | USD 63,300 |
| Known debt; not read | USD 12,000; A-05 | USD 14,500; B-03 |
| Zero debt, read | A-04 | B-07 |
| Health factor change | A-01, 1.60 to 1.44 | B-02, 1.80 to 1.62 |
| Stale price: observed, collected | A-02, 08:10:00, 11:59:00 | B-05, 07:45:00, 11:58:00 |
| Method change (ps-demo.3 to ps-demo.4) | A-06, 82 to 76 | B-09, 79 to 72 |
| Risk severity rise | A-08, 28 to 35 | B-04, 31 to 39 |
| Unsupported network | A-10 | B-06 |
| Imported line matches | A-04 | B-07 |
| If counted twice by mistake | 10 of 11, USD 66,500 | 10 of 11, USD 71,100 |
| Exceptions-only leaves out | A-04, A-07, A-09 | B-01, B-07, B-10 |
| Lending stress includes | A-01, A-02, A-05 | B-02, B-03, B-05 |
| Correction at 14:20 | A-02, USD 6,400 to 5,900; subtotal 56,500 | B-05, USD 8,000 to 7,500; subtotal 62,800 |
| Restriction | A-07 source text, internal use | B-01 source text, internal use |

## Observation sheet

One adjudicated record per participant and book. No names, email addresses, wallet addresses or raw notes:
the gate rejects identifying data.

| Field | Value |
|---|---|
| Participant code · organization code | |
| Book · order · process (current or new) | |
| Prototype commit · viewport · device | |
| Task · attempts · start · end | |
| Assisted (yes or no) · what was said | |
| Outcome: correct, incorrect, not attempted, dropout | |
| Critical errors | |
| Confidence, 1 to 5, asked before giving any feedback | |
| Screen, severity, owner and retest for each failure | |

## States and expected focus

Focus moves to the heading of each new screen. Tab follows reading order.

| `?scenario=` | What shows | Recovery | Focus lands on |
|---|---|---|---|
| `watchlist` | Ten positions, count, unknown coverage | Open a position, then back | Position heading, then the same row |
| `import` | One unmatched line beside its possible match | Undo | Import check |
| `decision` | Decision, reason, next review; an empty save is refused | Fill in the named fields | Report and sharing |
| `share` | Layout, copy, recipient, what leaves | Refusal says what to change | Report saved |
| `report`, `handoff` | Saved report; read-only for the reviewer, with the correction beside the original | Close and reopen | Report heading |
| `loading` | Nothing until read | Continue | Watchlist |
| `changed` | Newer snapshot exists; draft not saved | Keep the 12:00 snapshot, or discard | Decision or Watchlist |
| `missing` | Evidence did not load; no value in its place | Try again | Position heading |
| `blocked` | Recipient not allowed; nothing sent | Choose another recipient | Report and sharing |
| `offline` | Not saved or sent; decision kept in the tab | Try again | Report saved |
| `expired`, `denied` | No report details | Ask for a link or access | Same heading |

## Limits

- Not run: participants, physical devices, screen readers and browser zoom. The browser check emulates 320, 390,
  1440 and a 720 px viewport standing in for 1440 at 200%.
- "Machine-readable handoff" is a choice in the preview. It produces no file.
- The task wording and pass rules above are a proposal for the owner to approve before pre-registration.
