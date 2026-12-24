## Unreleased — Research pages can read the public API (#1387, #217, #218, #220)

Nothing changes for visitors yet: the research pages still show dated demo
data, and the switch to live data stays off.

- With the switch on, the asset index, asset page and rating record read the
  public API as it is served. Parts the API does not serve say so. A refused
  or failed request is "unavailable", never "not found" or a zero.
- A dated asset page or rating record says when a newer rating is in force, and
  says so when that could not be checked.
- If the current ranking is set back to an earlier snapshot, the index names the
  later one instead of calling it current.
- Every input behind a dimension is listed. The table used to show only the first.
- Accepted corrections appear on the asset timeline.
- NFT collections are listed by indicative value, which is never labelled or
  exported as a market capitalization.
- A link that asks for a filter or sort the list cannot apply says so.
- A missing coverage figure is no longer shown as 0%.
- Tables on the asset index and asset page stack below 900px, so nothing runs
  off a tablet screen.
- The dashboard welcome dialog keeps keyboard focus when the page is opened at a
  `#section` link and is still loading. Focus used to drop to the page behind.
- A ticker link no longer stays on "loading" when the lookup fails.
- The asset index loads its export code when a reader first exports, not with the
  page. This keeps the page within its script budget.
