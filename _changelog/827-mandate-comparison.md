## Unreleased — Compare draft investment limits on frozen exposure (#827)

The investment policy prototype can review local positions, compare a draft with the current policy and download the decision pair. The comparison retains original breaches, unassessed positions and the evidence behind both revisions.

**Stored policies and exceptions.** No route uses this yet, and client books stay off.

- A client book can keep versioned investment policies. A reviewer puts a new version in force after seeing its dry run on a frozen portfolio. Nobody accepts their own version.
- An exception to a breach names the person assigned, the reason, the evidence and an expiry within the policy's limit. A reviewer who did not ask for it approves or rejects it. The breach is always shown, and a rejected or expired exception never excuses it.
- The database itself refuses to edit, replace or invent history. Holdings are never stored, only their digest.
- Account export and deletion cover the new tables.
- A review says when its limit was accepted only after the portfolio's date. A policy whose owner has lost access cannot come into force.
- A version that starts later leaves today's limit and its exceptions in place until its start date. A review of an older portfolio uses the limit that applied on that date.
- Research and tests: the holdings of a stored portfolio run can be tested against a limit. A wrapped holding counts once under its issuer, an old or missing price leaves the limit undecided, and the evidence of an exception leads back to the exact holdings.
- A bridge limit no longer treats holdings that use no bridge as a gap in the evidence.
