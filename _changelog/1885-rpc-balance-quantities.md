## Unreleased — A malformed balance from a node is no zero, and verifies nothing (#1885)

- The HTTPS node adapter read an empty balance answer (`0x`) as 0. A balance is now accepted only as the standard writes it (EIP-1474): no bare prefix, no leading zero, at most 256 bits. Anything else is `malformed`.
- The capability check marked recent state and archive as verified when a node answered a balance request without an error, whatever the answer was. It now reads the answer. The same holds for the log and batch checks. A capability whose answer could not be read is recorded as `failed_verification`.
- A check that fails or cannot finish takes back what an earlier one verified. A later read does not restore it.
- A Transfer event whose data is no whole word is returned as the node gave it, not as an amount of 0. Transfer events can now be asked for by topic; until now every such request was refused.
- Empty contract answers and accounts without code stay valid.
