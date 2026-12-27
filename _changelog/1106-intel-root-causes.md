## Unreleased — Root-cause ledger for CI failures (#1106)

- `tools/intel/lib/root-causes.mjs` keeps hypotheses about a fingerprinted failure apart from confirmed causes, in an append-only, hash-chained ledger. A hypothesis is confirmed only when its stored evidence shows four things: the failure on a trusted default-branch run before the fix; a merged repair approved on its head commit by someone other than its author; the same assertion passing on a trusted run after the fix with no recurrence; and a confirmer independent of the proposer and the repair author.
- Refused attempts are kept with reason codes. Loading a ledger re-runs every rule, so a forged or re-hashed confirmation does not load. A recurrence after the fix reopens the cause.
- Suspected locations from INT-034 are recorded as unresolved and never count as evidence.
- Fixture-only, offline; nothing runs in CI yet. Status: provisional until INT-001 (#1069) is accepted.
- Review and ledger times are compared as instants, not as text: a change request half a second after an approval now counts. Dates that do not exist are refused.
- `tools/intel/lib/failure-dossier.mjs` joins one failure to its confirmed cause, reviewed repair pattern, replayed regression fixture and rejected solutions. It joins only through keys the stores verify, and lists what is missing or cannot be joined.
- The ledger remembers a failure that comes back after its cause was confirmed, also when the report leaves the earlier entry out (`recurrence_omitted`). A review recorded after the confirmation is refused.
- A recurrence that a refused confirmation already showed cannot be left out of the next request. A trusted failure on a commit outside the given history is refused (`occurrence_outside_history`).
- Older ledgers still load. Each entry is judged by the rules it was written under, and new entries follow the current ones (`rc/2`).
- A failure that says nothing but `exit code 1`, or whose text was withheld, can no longer be given a confirmed cause (`failure_not_identified`, rules `rc/4`). Different failures share that fingerprint.
- New text that INT-015's detectors would redact is refused, not only the fixed credential shapes.
- The failure dossier reads admissions from the replayed INT-025 log, not from its caller. It keeps repairs that were proposed or attempted and did not hold, and says for each solution whether it is proposed, attempted, rejected, verified or qualified. A reviewer who took part in the repair is recognised under other forms of the same name.
