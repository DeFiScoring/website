## Unreleased — abstention caching and Pages validation (#551, #552)

- Cache labelled protocol abstentions for five minutes in a separate namespace, preserving HTTP 502 for unavailable inputs and leaving scored/last-good data intact. Wallet abstentions retain their 120-second default.
- Require wallet sign-in to be enabled on the Pages auth probe. The smoke matrix checks no-store and pairs unbound HEAD refusals with same-path GET proof.
- Record the owner-confirmed shared-SHA default and explicit Worker-revision override.
