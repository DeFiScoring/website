## Unreleased — Research views: focus on the heading after navigation, not-found under the SPA fallback (#136, #139)

- After a deep link, a reload or back/forward, keyboard and screen-reader focus
  lands on the research view's heading. Sorting, filtering and the as-of select
  still keep focus on their own control.
- An unknown asset identifier says "Asset not found" when the Pages fallback
  answers the missing record with the home page, instead of reporting an outage.
- The display-currency select on the audit and dashboard pages shows a focus
  ring again, and the methodology score table scrolls inside its box on narrow
  screens instead of widening the page.
- Each row of the asset index CSV now ends with a `demo` column, `true` while
  the index shows invented figures. The JSON export and the asset export
  already said so.
