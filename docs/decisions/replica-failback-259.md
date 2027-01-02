# Decision card: does a drained replica need failback evidence to serve again? (#259)

**State:** decided on 2026-12-26 by the designated owner: **option 3**, automatic checks by the controller
([record on #1676](https://github.com/DeFiScoring/website/pull/1676)). It is built; see "What was built" below.
**Deciding role:** the designated owner.
**Prepared:** 2026-12-25, Session 03.
**Related:** #214 (drain and failback are Super Admin actions behind step-up), #423 (independence of spares).

## The question

May a replica whose drain completed serve again without fresh failback evidence?

*Failback evidence* is what `failback()` checks: the node proves its network identity again, has caught up to the
finalized checkpoint, and gives the same block hash there as the canonical one and as the serving node.

## What the code did before the decision

From [`worker/lib/chain/ha-controller.js`](../../worker/lib/chain/ha-controller.js):

- Only a drain in the state `draining` keeps an instance off the route. `complete` and `cancelled` do not.
- Nothing moves back by itself while another instance serves well.
- When the serving instance is lost, or nothing serves and an instance connects, the controller promotes. A drained
  instance is then a candidate like any other. If it is the preferred one, it is the **first** candidate.
- A promotion checks less than a failback. At connect: network identity. At promotion: the credential, the lease, and
  a node at most `maxStandbyLag` (2) blocks behind. It does not compare a block hash.
- Every read is still checked: a reply whose hash at the checkpoint is not the canonical one is refused. So a diverged
  node costs availability, not a wrong stored value.
- An instance that stayed connected through its maintenance does not even prove its identity again.

`test/workerd-node-controller.mjs` recorded this: after a completed drain and a restart, `a1` served again on reconnect
and no `failback` event existed. It now requires the evidence.

The design map on #214 says "Nothing fails back automatically". It does not say whether this covers a failover to a
drained instance. That is the gap.

## Options

| Option | Consequence | Evidence it needs |
|---|---|---|
| 1. Keep today's rule | Best availability: a drained instance is a spare at once. A machine that was just changed can serve with no hash comparison, and no person has approved it. | None. Accept in writing that the per-read hash check is enough. |
| 2. Evidence always, by an operator | After a completed drain only an approved `failback()` lets it serve. Strictest, and matches the design map word for word. With two replicas, losing the other one stops reads until a person acts. | The change routes of #214 must be open, or nobody can approve. A measured time for an operator to respond. |
| 3. Evidence always, checked by the controller (recommended) | A drained instance is held back until the controller has run the failback checks since the drain completed. It may then be a spare. Moving the route back while another serves stays an operator action. A node that fails the checks stays out, and the refusal is recorded. | A rehearsal on simulated nodes: drained, then healthy, behind, diverged and on another network. |

A cancelled drain is a separate, smaller question. Its maintenance may have started. The recommendation is to treat it like a
completed one, because the controller cannot know.

## Recommendation

Option 3. It closes the gap where the risk is, right after maintenance, and needs no person at night. It costs one identity
read, one head read and one block read for each drained instance.

## What a change would need

- Options 2 and 3 need a mark that survives a restart: "drained, not yet verified". The simplest is to keep the drain
  `complete` as a block, and add a state `returned` once the evidence passed, with the checkpoint number and hash.
- That changes the CHECK constraints and the transition trigger in migration 0083 (still unmerged), `DRAIN_STATES`
  in `ha-store-d1.js`, and the executable specification `test/sim/ha-oracle.mjs`.
- If 0083 merges first, the change needs a migration that rebuilds two tables. So deciding before the merge is cheaper.

## What was built

- The state `returned`, with the checkpoint number and hash, and the reason of the last refusal, in 0083 (unmerged), the store,
  the controller and the specification. Six timelines in `test/sim/scenarios/ha/drain-return-*.json` and `drain-cancelled-return.json`.

**Two points the owner has not decided.** Until then the stricter rule holds in both:

- **A cancelled drain** needs the same evidence as a completed one, as recommended above.
- **The age of the evidence:** it is read again at the moment of each promotion, so no age limit is set.

## To record with the decision

- The option, the role that decided and the date.
- Whether a cancelled drain follows the same rule.
- For option 3: how old the evidence may be when the instance is promoted.
