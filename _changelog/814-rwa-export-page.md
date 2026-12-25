## Unreleased — RWA research export: data files survive a blocked PDF library (#814)

- The full report builds a PDF, a CSV and a JSON file. When the PDF library could not load, none of the three was downloaded. The CSV and JSON are now downloaded and the page says why the PDF is missing.
- The result message is announced to screen readers.
- On narrow screens, the result tables scroll inside their own frame. They were cut off before.
- A browser suite checks the export with synthetic data: sample and wallet reports, a disputed reserve, a locked redemption, a stale module, an unpriced holding, keyboard use, recovery and reflow. Exporting sends no request.
