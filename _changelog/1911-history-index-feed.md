## Unreleased — Chain History: the index follows the history store, on invented blocks (#1911, #1880, 2 January 2027)

- **The index is connected to stored history.** It adds new final blocks, fills older ranges when they arrive, and takes itself back at once when the history is frozen. After a replaced final block it refuses until it is built again.
- No service uses it. No binding, route, migration or stored data. Design: `docs/architecture/history-index.md`.
