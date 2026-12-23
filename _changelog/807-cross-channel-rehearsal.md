## Unreleased — Cross-channel rehearsal fixes: price acceptance and restore that keeps revocations (#807, #872)

- **The rehearsal runs again.** `test/cross-channel.mjs` crashed on main because the confirmed hosted run reserved spend without the explicit price acceptance now required by #856–#861 (`price_not_accepted`). The fixture now accepts exactly the quote it reserves. The one-debit and no-charge checks pass again.
- **Restore keeps revocations.** Grant backups no longer bring a revoked host back. Revocations go to an append-only journal, and `restoreGrants` re-applies it and refuses to run without it. Three new checks cover this: the withdrawn Claude grant stays revoked after a restore, ChatGPT stays live, and a restore without the journal is refused. The store is in memory until a migration slot is assigned.
- **Not covered.** Live hosts, a live hosted model, the Pro PDF and design frames, durable (D1) grant storage, and reviewer sign-offs.
