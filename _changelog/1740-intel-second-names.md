## Unreleased — Intelligence engine: one person under two names is one person (#1740, #1093, #1094, #1083)

Internal engineering-intelligence system only. Nothing is deployed and no customer feature changes.

- Fixed: the person or program that submitted an item could approve it under another version or prefix of the same name. Admission, reviewer grants and identity merges now refuse that, and one party cannot hold two grants.
- Fixed: a password or key written as quoted JSON inside free text, such as `"client_secret":"…"`, was not redacted when it was short.
