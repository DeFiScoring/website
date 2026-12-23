## Unreleased — Research pages' live mode reads the served API (#1405, #217, #218, #220)

- Live mode, still off, reads the `/api/v1` routes the Worker serves through the new `assets/js/research-live.js`. Before, it expected routes and shapes that were never built, so the index had no rows. An answer that is not a v1 envelope is shown as unavailable, never as empty, and there is no fallback to demo data.
- Compare, peers, the timeline, the methodology changelog and the licence register have no route yet. Live mode says so and sends no request.
- The research index no longer scrolls sideways between 761 and 830 px; up to 900 px its secondary columns move into each row's details, as on phones.
- An unknown coverage is no longer printed as 0%, and trailing zeros of a capitalization's fraction are dropped.
