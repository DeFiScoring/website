## Unreleased — A paged log read keeps its whole filter (#1886)

- `getLogsPaged` of the strict reader dropped `topics` and an empty `address`, and answered as if they had been applied. Every page now carries the whole filter.
- A filter that cannot be applied, or a field the reader does not know, is refused before anything is sent. The same rule holds for every source behind the typed interface.
- Events outside the filter are refused, also when the source ignored it. Reads without a filter answer as before.
