## Unreleased — Wallet sign-in names a known chain (#238)

- A wallet sign-in or wallet link whose message names a chain the service does
  not know is refused (`401 unsupported_chain`) before its nonce is spent. The
  site itself always signs with chain 1, so nobody using it is affected.

**Verified identity for staff, off by default.**

- The owner chose a passkey as the second proof for people with an administrator role. Migration 0081 stores the link between an account and a verified person: an opaque reference, never a name or a document.
- A second owner checks the person, matches the passkey, and confirms it with a wallet signature. Nobody can verify themselves.
- When it is switched on, an administrator without an active link, or who has not used their passkey in this session, gets a 403 with the reason and can change nothing. A customer's account is not affected.
- The console header no longer shows an email beside "admin".
- The admin console has an Identity section for all of this. Someone who is refused because they have not used their passkey is told so, and the console stays open.
- With staff roles, a section your role does not cover says so. Before, one such refusal closed the whole console.
- It cannot be switched on usefully yet: the owner still has to set how long a link lasts and which host the passkeys belong to.
- A passkey waiting for a verifier cannot be exchanged from another session, a confirmation covers one version of the link, and two owners cannot revoke each other at the same moment.
