## Unreleased — Design of the Chain History platform (#1875)

Nothing is created, deployed or switched on, and no page or API changes.

- `docs/architecture/chain-history-platform.md` describes separate development,
  staging and production environments for a future Chain History API, with costs,
  open decisions, and how to drain one chain or back out.
- `tools/history/` holds the manifest, the Wrangler configuration and a Worker that
  refuses every request. `scripts/history-infra-check.mjs` refuses a resource shared
  by two environments or with the site.
- A host agent core keeps one outbound connection for a private node. It survives
  reconnects and key rotations, and stops when the node is on another network.
