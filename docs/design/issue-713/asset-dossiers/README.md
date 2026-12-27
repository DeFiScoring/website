# Class dossiers and look-through: frames and results (#814, #815)

Route `/dashboard/dossiers/`, tabs **Asset classes** (`#class`) and **Exposure** (`#exposure`), on a build with
`pro_shell` and `pro_reports` on. Synthetic data and a stubbed Pro account. **Emulated Chromium only:** no phone, no
screen reader and no person has tested these screens.

Regenerate the frames and run the checks:

```sh
node docs/design/issue-713/asset-dossiers/test-dossiers.cjs --capture
```

## Frames

| Frame | What it shows | Entry and return |
|---|---|---|
| [D14 phone](evidence/D14-Class-Phone-390.png) · [320 px](evidence/D14-Class-Reflow-320.png) · [desktop](evidence/D14-Class-Desktop-1440.png) | Stablecoin fields: two dated, two withheld with a reason. On a phone each row is a block of labelled lines | Sidebar → Dossiers → Asset classes |
| [Native asset](evidence/D14-Class-native-390.png) · [stablecoin](evidence/D14-Class-stablecoin-390.png) · [collateral](evidence/D14-Class-collateral-390.png) · [real-world asset](evidence/D14-Class-rwa-390.png) · [NFT](evidence/D14-Class-nft-390.png) | Every template: missing supply, disputed reserve, stale oracle, locked redemption, thin floor | Asset class list; focus stays on it |
| [D14 peers](evidence/D14-Peers-Not-Ranked-390.png) | Four ranked peers, one of them delisted with its history, and three that are not ranked, each with its reason | Below the fields |
| [D15 phone](evidence/D15-Look-Through-Phone-390.png) · [320 px](evidence/D15-Look-Through-Reflow-320.png) · [desktop](evidence/D15-Look-Through-Desktop-1440.png) | A wrapper shared by two strategies. Each claim is counted once | Sidebar → Dossiers → Exposure |
| [D15 unresolved](evidence/D15-Unresolved-390.png) | A cyclic position, excluded from the value. The conclusion is withheld. Junior exhausted first | Same tab |
| [D15 not cash](evidence/D15-Not-Cash-390.png) | Pending, receivable and restricted value apart from what is available now | Sample position list; focus stays on it |
| [D14 interrupted](evidence/D14-Interrupted-390.png) · [D15 interrupted](evidence/D15-Interrupted-390.png) | Storage refused: nothing carried, nothing saved, still on the page | Try again, or go on reading |

## Results

| Check | Result |
|---|---|
| Widths 320, 360, 375, 390, 430, 768 and 1440: no word is split, no sideways scroll, also at 200% text | Pass |
| Every class: a shown field has a date and evidence; a withheld one has a reason; no aggregate | Pass |
| Keyboard: the lists keep focus after a change; Enter carries a section to Reports; Back returns to the same tab | Pass |
| Denied or incomplete: storage refused, a cyclic leg, claims that are not cash | Pass |

Found while making the frames, and fixed with them: on a phone the six-column table split words ("Wit / hhe / ld").

The print output of both sections is covered by `test/pro-shell.cjs` (sections in the report) and `test/pro-attachments.mjs`.

**Not run:** iPhone with Safari, Android with Chrome, VoiceOver, TalkBack, NVDA and a printer. The scripts for them are
in [`docs/validation`](../../../validation/manual-runs.md). Until then #814 and #815 stay open.
