## Unreleased — Internal intelligence: reviewer authorization and separation of duties (#1094)

- `tools/intel/lib/reviewer-authz.mjs` adds scoped reviewer roles on top of the INT-004 `reviewer` service identity. A person needs a live, owner-issued grant whose role covers the command, the knowledge kind and the data class.
- Separation of duties: the submitter, every processor of the item, excluded people, and anyone holding the release-signer, collector-operator or processor-operator duty are refused.
- `reviewerGate()` plugs into the INT-025 admission state machine. Every decision, allowed or refused, is recorded in a hash-chained audit log.
- `tools/intel/contracts/reviewer-authz.v1.json` is the role-matrix contract, and `docs/intel/reviewers.md` documents it.
- `test/intel-reviewer-authz.mjs` has 69 checks, offline, with synthetic people. Threat `NT-T07-a` is now implemented.
- Internal tooling only: no production file changes, and nothing is provisioned, granted or deployed.
- `reviewerGate()` validates the grant registry on every call and refuses all decisions under an invalid one (`registry-invalid`).
