## Unreleased — Research screens share one table (#535)

The asset index, comparison, watchlists, saved views, portfolio exposure and
reviewer incident tables now render through the shared table module. They look
and behave as before, apart from the Rank and Coverage headings on the index,
which now line up with their numbers.

- One formatter for capitalization and coverage on the index and comparison.
- A static check stops these screens from building their own table markup again.
- The module's interactive half is a separate file, loaded only by the asset
  page. The breadcrumb script is now inline. No page budget was raised.
