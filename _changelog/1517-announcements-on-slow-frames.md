## Unreleased — Opening a saved view is announced together with the page's own message (#1517)

- On a slow device a screen reader could hear only that a saved view was
  applied, without the number of assets shown. The page now waits for its own
  message, however late it is drawn.
- Browser tests wait for an announcement instead of reading it at once, which
  made CI fail now and then.
