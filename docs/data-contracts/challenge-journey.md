# Challenge journey (#752, evidence G9)

Contract version `1.0.0`. Module: `worker/lib/challenge-journey.js`. Suite: `test/challenge-journey.mjs` (66 checks, fixture `test/fixtures/challenge-journey/fixture.json`). Prototype: `prototype/challenge/journey.html?preview=challenge_journey`, built by `scripts/build-challenge-prototype.mjs`. Browser check: `scripts/validation/challenge-browser.mjs`.

The module adds the recipient, reviewer and approver handoff on top of #750's `worker/lib/correction-cases.js` (`CaseFile`, `ReviewPanel`, `buildNotice`, `classify`). It does not change that file. It is pure: no D1, KV, fetch or clock, and every time is passed in.

## Roles and functions

| Role | Function | Rule |
|---|---|---|
| recipient | `submitChallenge` | Needs a grant for the version's book and that version, an unexpired link, and a dated `pro` or `advisor` artifact. The target is one statement or one wallet association in that version. The case id is derived from (viewer, version, target), so a repeat returns the same case. |
| recipient | `recipientStatus` | The case id, status, text, version, target and a return link. After publication it adds the replacement (or that it is unavailable), what changed, what is still valid, notice tallies (failed, pending, delivered and read are kept apart) and the offline-copy note. If access is revoked or restricted, or the viewer is someone else, it returns only `{case_id, status: "restricted", text}`. |
| reviewer | `assign`, `recuse`, `reviewerView`, `seal` | A declared conflict recuses at assignment. A later recusal discards that reviewer's sealed judgment unseen and returns the case for assignment. A reviewer sees their own judgment and only whether colleagues have sealed. |
| approver | `approverView`, `adjudicate`, `publish` | Nothing to compare until both judgments are sealed. Only the case's final authority can adjudicate or publish. `publish` needs an approval or adjudication on the current evidence and artifact digests; otherwise it returns `stale_approval` or `not_approved`. |
| any surface | `versionStatus`, `renderStatus(s, 'history'|'html'|'print')` | One status line per version. HTML wraps it in `role="status"`, and print prefixes the state. |

## States shown to the recipient

`received`, `awaiting_assignment`, `in_review`, `insufficient_evidence`, `no_judgment`, `disputed`, `publication_pending`, `corrected`, `new_event`, `upheld`, `withdrawn` and `restricted`. Every state has a sentence in `STATUS_TEXT`, and colour is never the only signal.

## Correction versus new event

- A value-changing judgment (for example `evidence_correction`) needs a replacement version. The original gets `replaced_by` and the replacement gets `replaces`. Statements whose value differs are listed as changed; the rest are listed as still valid. Worked example: debt 80,000 → 88,000 moves HF from 1.2500 to 1.1364, while collateral and threshold stay valid.
- `new_observation` publishes nothing over the original, which stays `current`.
- Publication requires a new, nonempty replacement version ID and unique statement IDs. A stored version is never reused, and a superseded original cannot fork into another replacement. The synthetic in-memory journey copies replacement data, prepares the notice before applying the new version, and refuses a repeat with `already_published`. A failed notice preparation leaves the case awaiting publication. Published cases are terminal for assignment, review or edit; further corrections must use a separate case. These checks are model-level only, not proof of an atomic persistent store.

## Revocation and restore (pending #751)

`revoke` and `restoreProfile` set synthetic grant fields (`revoked_at`, `restricted`). This module proves that the journey honours them:
- the status becomes minimal;
- the review can still finish;
- notices to the revoked account are suppressed and counted;
- a restored but restricted profile stays minimal.

That revocation survives replay and restore is #751's guarantee, not this module's.

## Evidence

| Acceptance item | Evidence |
|---|---|
| 320, 390, 768 and 1440 px challenge path; duplicate gives one case | `challenge-browser.mjs`: keyboard path, focus, overflow and the same case id at each width. Unit checks are in AC1. |
| Blind review, recusal, distinct states, stale approval | Suite, AC2 |
| Two-way links, what stays valid, new event versus correction, restricted minimal status | Suite, AC3 |
| Revocation, expired link, unavailable replacement, failed notice, offline copy, restricted restore | Suite, AC4. Revocation and restore are synthetic. |
| The same status in history, HTML and print | Suite, AC5. The print stylesheet is checked in the browser. |
| Screenshots | `docs/validation/challenge/` (390 and 1440 px) |

## Not run

- A real screen reader. The browser check records the ARIA snapshot instead.
- Browser zoom. The 320 px width stands in for 400% zoom of a 1280 px window.
- The Claude Design frames from #716: no design board exists yet.
- Live notices, accounts and routes: none exist, by design.
