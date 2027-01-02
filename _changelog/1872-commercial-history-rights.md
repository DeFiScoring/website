## Unreleased — Rights for a paid chain history service are checked before anything else (#1872)

- New decision record for the planned Chain History API, with a row for each source, part and chain. **Every right is unset, so every request is refused.**
- New rules decide per source, method, country, customer use, storage and date. They run before a cache read, a provider call or a charge.
- A withdrawn right takes down the stored data made with it and blocks publishing it again.
- Nothing on the site uses this yet.
