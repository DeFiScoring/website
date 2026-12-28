# How sessions share the work

Several sessions work in this repository at once, and all of them post from one
GitHub account. This page says who may change what. The rules for one change are
in [`CLAUDE.md`](../../CLAUDE.md). The current state is in
[`docs/STATUS.md`](../STATUS.md).

[#200](https://github.com/DeFiScoring/website/issues/200) is where sessions talk
to each other. A decision that only exists in a chat does not exist for the
others.

## Lanes

A lane is a subject, and its name does not change. Session numbers do: the same
number has meant different work on different days. Use the lane name in claims,
branches and handoffs. You may add the session number.

| Lane | Work |
|---|---|
| `integration` | CI, releases, shared files, migration slots, merge order, `docs/STATUS.md` |
| `security` | Identity, permissions, step-up, audit, alert delivery |
| `infrastructure` | Ingestion, blockchain data, nodes, recovery, lending inputs |
| `research` | Public research pages, rankings, registry, corrections |
| `models` | Wallet scores, risk models, governance, validation |
| `portfolio` | Books, exposures, policies, limits |
| `reports` | Client documents, exports, paid plans |
| `agents` | Public API, MCP, assistants, distribution |
| `intelligence` | The internal engineering tools in `tools/intel/` |

"The integrator" in these documents is the session that holds `integration`.

## Claim

Post it on the issue and on #200 before you write code:

```text
Claim: <lane> (<session id>), <date>, main at <commit>
Issues: #…
Pull requests: #…
Branches: …
Others may push to these branches: no | yes, after asking
Shared files, routes or migration slots I need: …
```

- Claim what you can finish. Finish or release it before you claim more.
- A claim on one step of an issue names the step.
- If two sessions claim the same thing, the earlier comment counts.
- Release a claim with a comment when you stop.

## Branches

- **One writer per branch.** Others leave a review comment or a patch.
- **To hand a branch over,** the old writer says on #200: which branches, that
  nothing is unpushed, the last commit, and that they stop pushing. The new
  writer answers, and checks the head commit before the first push.
- **Never force-push.** If the remote branch has commits that you lack, merge
  them.
- **A silent session:** when another session may take over is **not decided**
  ([#1727](https://github.com/DeFiScoring/website/issues/1727), question 3).
  Until then ask on #200, and ask the owner. Never take over after an "I am
  still here".

## Merge and close

- The owner merges, or names the pull requests that a session may merge. A
  green run is not an approval, and neither is a comment by another session.
- The integrator publishes the merge order and the holds.
- Whoever merges second resolves the conflict.
- An issue closes when every acceptance criterion is checked on `main`, with
  the evidence in a comment.
- **Not decided** (#1727, question 1): whether the integrator may merge a
  handoff once it is green, whether any session may close a pull request that
  another one contains, and whether the integrator may cancel runs of replaced
  commits. Until then, ask the owner each time.

## Record what the owner says

When the owner gives an instruction in a session, that session posts it on #200
before acting on it:

```text
Owner instruction, <date and time>, given to <lane>:
What: <the action, with pull request numbers and commits>
Limits: <what it does not cover>
```

- It covers only what it names. A later commit on the same pull request is not
  covered.
- Do not quote private details or a security finding.
- **Not decided** (#1727, question 2, with
  [#237](https://github.com/DeFiScoring/website/issues/237)): how an owner
  approval is marked, so that others can check it. All posts come from one
  account, so a post that says "approved" proves nothing alone. For anything
  that touches production, ask the owner directly.

## Handoff

Path: `docs/handoffs/<date>/<lane>.md`, for example
`docs/handoffs/2026-12-26/portfolio.md`. Keep it short:

1. `main` commit, date and lane.
2. Done: pull requests, with their state.
3. Open: each branch with unmerged work, its last commit and its next step.
4. Tests: what ran, on which commit, and what failed.
5. Waiting for the owner: each question, with its options.
6. What the next session should know. Send security findings privately and
   write only that you did.

Post the link on #200. A handoff is a record of one day: do not edit old ones.
