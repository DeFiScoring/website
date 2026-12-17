## Unreleased — Cross-channel rehearsal across app, REST, MCP hosts, offline file and a mock hosted explanation (#807, #872)

- **One decision, seven channels.** `test/cross-channel.mjs` (49 checks, synthetic) compares exact values, signs, denominators, timestamps, evidence and exclusions with the app's revision. An omission or format difference passes only if a policy is recorded for it. The discrepancy count is 0, and the decision is "pending reviewer sign-off", not "go".
- **Ratings parity.** REST `/api/v2` and the MCP hosts return the same body for approved and null ratings. When a source stalls, both suppress the live value and keep the historical read. External hosts get one masked refusal code. The parity manifest matches on every channel.
- **One debit only.** Only the user-confirmed hosted run (a mock on main's `PayerLedger`) is charged. Reads, retries, REST, offline calculation, rejected drafts and stale requests are not. The billing trace is content-free.
- **Restore keeps revocations.** Grant backups no longer bring a revoked host back: `restoreGrants` re-applies the revocation journal and refuses to run without it.
- **Not covered.** Live hosts, a live hosted model, the Pro PDF and design frames, runtime uptime and recovery metrics, and reviewer sign-offs.
