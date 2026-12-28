## Unreleased — Internal intelligence: independent knowledge admission state machine (#1093)

- `tools/intel/lib/admission.mjs` adds the INT-025 admission state machine. Its states are `quarantine`, `candidate`, `review`, `approved`, `rejected` and `revoked`.
  - Illegal transitions, self-approval and non-independent reviewers are refused with reason codes.
  - Approval is bound to the content digest and needs cited evidence and a rationale.
  - Identity (INT-022) and usage-rights (INT-023) gates are injected and deny by default.
  - Every command, applied or refused, goes into a hash-chained audit log that verifies and replays.
- `tools/intel/contracts/admission-state.v1.json` is the versioned contract (`intel.admission-state.v1`), and `docs/intel/admission.md` documents it.
- `test/intel-admission.mjs` has 76 checks, offline, with synthetic identities. It is in the manifest's deferred lane.
- Internal tooling only: no production file changes, and nothing is provisioned or deployed.
- A submission whose `evidence` is not a list is refused as `invalid-submission` and logged, instead of throwing.
- **Evidence has to exist.** Promoting, revising or approving an item now requires that every cited artifact is on record as collected evidence of that kind. An unknown or rejected one is refused, and so is a system where this check is not connected.
- **An approval marks its evidence as admitted**, in the same transaction. Before, the source of approved evidence would have been deleted from quarantine after 14 days.
- An approval has to cite everything the item was proposed with. It may add more. Over the review endpoint, the cited artifacts must also still be in storage.
- The shared test helper for repair patterns cites the whole proposal when it approves, as admission now requires.
