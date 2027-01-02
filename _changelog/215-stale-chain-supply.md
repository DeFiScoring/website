## Unreleased — A market cap says when its chain data is out of date (#215)

- When every node is behind, or the reads have stopped, the last supply reading stays in use. The public answer and the pages showed it as if it were up to date. The asset page, the ranking and the comparison now mark it **Stale**, and the asset page names the block and its time.
- The API says the same in `supply_freshness`. The value stays as published: never changed, emptied or set to 0. The mark disappears with the next up-to-date reading.
- The limit is the existing budget of two days, which is still provisional. Only supply read from a chain is marked. A page of a past date or snapshot stays as it was published.
- No such reading is stored today, because the node reader is switched off. So nothing changes on the live site yet.
