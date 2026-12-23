## Unreleased — Research pages can read the public API (#1387, #217, #218, #220)

Nothing changes for visitors yet: the research pages still show dated demo
data, and the switch to live data stays off.

- With the switch on, the asset index, asset page and rating record read the
  public API as it is served. Parts the API does not serve say so. A refused
  or failed request is "unavailable", never "not found" or a zero.
- A missing coverage figure is no longer shown as 0%.
- Tables on the asset index and asset page stack below 900px, so nothing runs
  off a tablet screen.
- The dashboard welcome dialog keeps keyboard focus when the page is opened at a
  `#section` link and is still loading. Focus used to drop to the page behind.
