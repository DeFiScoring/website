## Unreleased — Permitted-use policy: spelling cannot bypass a refusal (#1296)

Research policy module only. Nothing in the product changes (#823).

- An automated credit decision is refused however its request kind is
  spelled: with spaces or hyphens, in any letter case, with invisible
  characters or with full-width letters.
- Disallowed claims are matched across non-breaking spaces, repeated
  spaces, invisible characters and full-width letters.
- A request kind or distribution that is not text, or a request that
  matches two policy rows for the same use, is now blocked instead of
  permitted.
