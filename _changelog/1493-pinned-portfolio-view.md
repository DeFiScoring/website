## Unreleased — A saved portfolio view can be pinned to one stored run (#1493, #233)

- A portfolio view can now name one stored look-through run. Only the account that owns the portfolio can pin it or read it.
- The Views menu on the portfolio page saves the run on screen, or a live view.
- The portfolio page opens such a link on that run, with its date and a link to current data. Before, it always said the run was unavailable.
- If the run is gone, the page and the views list say so. No other run is shown in its place.
- Look-through and concentration reads accept `run`. Everything here stays off until `SAVED_VIEWS_API_ENABLED` and `PORTFOLIO_RISK_API_ENABLED` are `"true"`.
- The stored runs of a portfolio can be listed, newest first, so a run can be found and named. The list shows dates and ids, no figures.
- The portfolio page has a Stored runs list, closed until opened. Each date opens that run as a pinned view.
