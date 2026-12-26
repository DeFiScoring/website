## Unreleased — Research assistant page, off by default (#806)

- A new page at `/dashboard/research-assistant/` answers what a price fall would change in one portfolio. Every statement shows its evidence, and holdings left out are named.
- Answers use fixed wording from a stored calculation. No AI service is called.
- The portfolio is read only after the person allows it. Withdrawing permission clears the page.
- Before a figure is shown, the page checks the stored calculation against the portfolio it read. If they do not match, it shows no figure.
- A loan on other collateral than the asset asked about is named as not covered, because its collateral may be made from that asset.
- With no portfolio, the page shows a labelled sample on invented holdings.
- "Something looks wrong?" under an answer saves a text copy of it, with each statement's evidence, for someone the person trusts to check. Nothing is sent, and the file says nobody has reviewed it.
- The page is built only when `research_assistant` is on, and it is off. The Risk Profiler and AI Risk Advisor stay as they are; they link to it once it is on, and so does the portfolio exposure page.
- The stress lab no longer prints $10, $20 and other round amounts up to $90 as "under $0.01".
