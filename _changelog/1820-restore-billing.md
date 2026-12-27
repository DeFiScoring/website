## Unreleased — The restore rehearsal counts events it had never seen (#1820, #531)

- A billing event first received after the restore point is now recorded as processed after a restore. Before, the rehearsal passed although the event was lost.
- A corrective-ledger entry of an unknown kind refuses the restore. An append-only trigger that guards only some rows is found.
- The in-memory rehearsal refuses the isolated target even once that environment is approved, and `--target=production` is refused instead of read as local.
