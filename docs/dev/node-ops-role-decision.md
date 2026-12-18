# Node operations: design role map vs the #292 matrix (owner decision)

Status: **decided by the repository owner; applied in `worker/lib/permissions.js`
on 2026-12-15 (S09).** The decisions are recorded on #214:

> **Owner decision recorded: the design role map is authoritative (2026-12-10, answer 1a).**
> This settles the 12 disagreements I listed earlier. The #214 Readiness-frame map wins over #292. Super Admin is #292's `owner`.

> **Owner decision recorded (2026-12-13): publishing a routing revision and draining are Super Admin only, behind step-up.**

Together they are 14 `MATRIX` changes: the owner gains `registry.read`,
`registry.endpoint.update`, `traffic.allocate`, `routing.publish`,
`endpoint.quarantine`, `credentials.rotate` and the new
`registry.endpoint.retire`; the infrastructure operator loses
`traffic.allocate`, `routing.publish`, `endpoint.quarantine` and
`credentials.rotate`, and does not get retire. The infrastructure operator
keeps register, verify and start shadow (`registry.endpoint.update`).
`node test/node-ops-payloads.mjs` now prints `DONE` for every pair and fails on
any `PEND`. The current matrix is in `docs/permissions.md`.

An earlier version of this page said the decision was to keep #292 (option 1).
The decision recorded on #214 is the opposite: the design map is
authoritative, which has the effect of option 2 below, plus a separate retire
permission and the 2026-12-13 routing decision. The analysis below is kept as
it was written before the decision.

## Where they differ

The #214 frame index role map (`test/fixtures/node-ops/design-role-map.json`,
transcribed by S13 for #427) is compared with #292 for every (action, role)
pair by `node test/node-ops-payloads.mjs`. In a tree that holds both #427's
payloads and #292's roles, it reports **12 cells** as observations, in three
themes:

| Theme | Cells | Design (#214) | #292 today |
|---|---|---|---|
| A. The owner operates nodes | 6: register/verify/shadow and retire (`registry.endpoint.update`), canary and allocation (`traffic.allocate`), roll back and quarantine (`endpoint.quarantine`), rotate or revoke a connector credential (`credentials.rotate`) | owner: allowed with step-up | owner: denied. The owner is deliberately narrow: roles, recovery and policy only, "not needed for day-to-day operation" (separation of duties, #239). |
| B. The owner reads node evidence | 1: `registry.read` | owner: yes | owner: denied (the owner has `audit.read` and `health.read`, not `registry.read`) |
| C. The infrastructure operator's reach | 5: canary and allocation, roll back, quarantine, credential rotation, retire | infra_operator: no | infra_operator: allowed (the role is defined as registry, credentials by reference, routing, allocation and quarantine) |

The auditor agrees everywhere (read only, no mutation).

## Options

1. **Keep #292.** The design's role map is updated so the operator runs nodes
   and the owner governs. There is no code change.
2. **Adopt the design.** The owner gains node mutations behind step-up, and the
   infrastructure operator is reduced to register/verify/shadow. Both are
   `MATRIX` edits in #292's file, plus `roles` and `admin-authz` test updates.
   This reverses #239's separation of duties.
3. **Split.** Theme B (owner read) is low risk on its own. A and C are decided
   together, because removing operator rights without granting them elsewhere
   leaves rollback and quarantine with no holder.

## Constraints whichever option is chosen

- Rollback and quarantine must keep at least one holder that does not need the
  owner. They are the incident controls.
- Step-up (#340, carried by #359) applies to whichever role mutates.
- The view follows the server's 403 and step-up responses and never infers a
  permission from the role name (`admin-nodes-view`, "a role denial … goes to
  the gate").

Reproduce: run `node test/node-ops-payloads.mjs` on a merge of #438 and #359
(0 conflicts). The 12 lines starting `OBS` are the cells above.
