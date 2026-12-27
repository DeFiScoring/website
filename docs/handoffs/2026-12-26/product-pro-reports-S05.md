# Product, portfolio and Pro reports handoff (2026-12-26)

Synthetic data only. Nothing was deployed, no migration was added or applied, no flag was turned on, and nothing was merged by this session. Claim: `DFS-20261226-PRO` on #200. The audit was made against `main` at `b3789ab93`.

**This audit is not independent.** One session made the audit and the fixes.

## Closed

#724, #736, #848, #851 and #852, each with a matrix of its criteria on the issue.

## Can close after a merge or a word from the owner

| Issue | What is needed |
|---|---|
| #849 | DeFiScoring/website#1780 on `main` |
| #231 | DeFiScoring/website#1772 on `main` |
| #777, #778, #782 | DeFiScoring/website#1756 on `main`; the reports session closes them. #782 also has a wording question for the owner |
| #1043 | DeFiScoring/website#1689 and #1747 on `main` |
| #719, #735 | the owner: every written criterion is met, and the matrix is on the issue |
| #725 | a last check after DeFiScoring/website#1798 |

## Open pull requests

None has a migration, a workflow change or a runner line. They do not depend on each other.

| PR | Issues | What it does |
|---|---|---|
| DeFiScoring/website#1770 | #779, #780, #781 | An approval holds for one report version and one person |
| DeFiScoring/website#1771 | #811, #815, #852 | Attached sections follow what the reader may see |
| DeFiScoring/website#1772 | #850, #230, #871 | A loan is never hidden by another row |
| DeFiScoring/website#1773 | #744, #750 | Field permissions and correction cases |
| DeFiScoring/website#1774 | #230, #231, #224 | One analysis read for a portfolio |
| DeFiScoring/website#1777 | #757, #811, #124 | Alerts fire again after recovery; a refused explorer is not an empty answer |
| DeFiScoring/website#1780 | #849 | A payment without a stated purpose stays unresolved |
| DeFiScoring/website#1788 | #829 | FX and payment dates as a report section |
| DeFiScoring/website#1791 | #222 | Evidence holds the capitalization known when the rating was made |
| DeFiScoring/website#1792 | #742, #833 | Outage during export, on every channel; packet for the device tester |
| DeFiScoring/website#1793 | #124 | A wallet scan that hits its limit says so |
| DeFiScoring/website#1796 | #814, #815 | Dossier tables can be read on a phone |
| DeFiScoring/website#1798 | #725 | Renewal terms in the plan prototype |
| DeFiScoring/website#1800 | #783, #230 | A missing rate or holder is never read as a number |
| DeFiScoring/website#1802 | #871, #843 | A report over several wallets starts from a snapshot |
| DeFiScoring/website#1804 | #845 | With two wallet extensions, only the picked one changes the active wallet |
| DeFiScoring/website#1753 | #1714 | Alchemy is removed |

## DeFiScoring/website#1689 and the three behind it

It conflicts with `main` since #1691 merged. A tested merge is on `claude/optimistic-einstein-7kiclu-ux-main` at `8c1177e44`: all 644 Node suites pass, and so do the browser suites for the score, sign-in, alert channels and page states. It is not pushed to the branch of #1689. Three results of the merge need a reader:

- Each score pillar now carries two facts: whether its read failed, and whether an account age is a lower bound. `improveFor()` takes both.
- `scoringFetch()`: callers on `main` pass `signal: undefined`, which switched off the time limit of scheduled reads. The limit now holds.
- A stored health factor that is used after a partial read keeps the time it was read.

After it: #1699, then #1746, then #1747, each on top of the one before.

## What is left on each issue

**Portfolio and Pro**

| Issue | Left |
|---|---|
| #871 | Loans and cash flow need a stored source before a report can hold them. An accepted AI note has no store. Frames, after #1746 |
| #843, #713 | Parents: they wait for their children |
| #850 | After #1772: a stored source for loans |
| #230 | After #1772, #1774 and #1800: relationships from the register for bridge and issuer look-through |
| #827 | Waits for #1599 (migration 0085). Then #1694 |
| #829 | After #1788: dated FX needs a licensed source |
| #743, #744, #745, #750 | Partial. The server side of saved and issued copies waits for the owner's open answers in the Pro register |
| #779, #780, #781 | After #1770: reviewer names and recusal; signing key, renderer and storage are the owner's |
| #783, #784 | The forms on the report page, after #1746 |
| #812, #816, #810, #811, #814, #815 | Frames, after #1747 |
| #234 | A "Save report" control, and the owner's `REPORT_RETENTION_DAYS` |
| #233 | #1480, and the owner switching it on |

**Alerts and journeys**

| Issue | Left |
|---|---|
| #757 | Frames and a browser check for deferred, unknown and reconciled deliveries |
| #116, #224, #225, #226, #227, #228, #232, #721 | Migration hold, owner settings or a study with people |
| #845 | After #1804: a physical phone with a wallet app |

**Public research**

| Issue | Left |
|---|---|
| #119 | The owner confirms that exactly half of the data still gives a score, marked partial |
| #124 | A status on stored rows needs a migration; tolerances are the owner's |
| #139 | Heading focus on nine views outside research |
| #140 | Firefox and WebKit in CI (integration lane); devices |
| #217, #218, #136, #216, #108, #536, #717, #718, #809 | The owner's research flag, licences or a study with people |
| #220 | Public changelog text, which the owner approves |
| #222 | Licence grants |
| #741 | The link to `/trust/`, in #1747 |

**People and devices:** #742, #805, #833. The packet is `docs/validation/device-test-packet.md` (in #1792). Every result in it is blank. Browser emulation is not device evidence.

## Decisions for the owner

1. #119: does a score with exactly half of its data still show, marked partial?
2. #719 and #735: close them on the matrix?
3. Who may push to the branch of #1689?
4. Pro register: R2, R6, R7 and R10 to R19 are open.
5. `REPORT_RETENTION_DAYS=365` switches saving on, so nobody set it.

## Next task

Merge order for this lane: #1780, #1772, #1800, #1770, #1771, then the rest in any order. Then #1689 with the prepared merge. After that, the forms of #783 and #784, and the frames.

## Checks

Results are in each pull request. Two things cost time and are worth knowing:

- CI runs 14 suites that `test/run.mjs` does not, among them `intel-financial-invariants`. A change to the loan code can pass the full local run and fail there.
- The generated prototype pages hold library paths. With `node_modules` as a link to another folder, `risk-pro-prototype` fails although nothing is wrong.
