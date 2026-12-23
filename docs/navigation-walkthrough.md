# Moderated walkthrough: find a subject, reach its evidence, return (#536)

**Status: written, not run.** Recruiting participants is the owner's decision.
No target is set until a baseline has been measured. The protocol (one task at a
time, question read word for word, timing, private notes) is the one in
[`discovery/task-list.md`](discovery/task-list.md).

**Setup.** Use a build with `research_entry: true` on synthetic data. Start each
task on the page named. Tell the participant that every asset is invented. Run
half the sessions at 1280px and half on a phone.

| Task | Starts on | Read this | Success | Limit |
|---|---|---|---|---|
| N1 Find | `/pricing/` | "Find the asset called Kelvin Labs. Its ticker is KEL." | Opens Kelvin Labs, not Kelvin Bridged AUR | 2 min |
| N2 Evidence | the page N1 ended on | "Pick one reason for this rating and show me where that figure comes from." | Reaches the source notes of an evidence item from a dimension | 3 min |
| N3 Return | the asset page, opened from the index filtered to native assets on 2026-11-24 | "Go back to the list you came from. Is it the same list?" | Returns to the index and confirms the filter and the date | 1 min |
| N4 Retired | `/dashboard/` | "Look up `ast_vnv02nh57xazzyke52x4fhtnw2`. Can you still use it?" | Says it was retired and names what replaced it | 2 min |
| N5 Portfolio | a sample portfolio | "Take your largest underlying asset and show me the evidence behind its rating." | Reaches an evidence item from the concentration table | 4 min |

N5 needs a portfolio the page can load. Run it only once that service is
available on the participant build.

**Record for each task:** success, partial or fail; seconds; clicks; the first
place the participant looked; any wrong subject opened. For N1, note whether the
participant read the "2 assets use the ticker" message.

**Ask at the end:** "Was there a moment you did not know where you were?" and "Did
the date ever change without you noticing?"

**Report:** sessions, successes, and median seconds among successes per task.
Do not state a percentage for fewer than ten sessions.
