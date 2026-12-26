## Unreleased — UI release map: owners, seven widths and recorded failures (#833, #713, #742, #542)

- **Release map (#833).** Each of the 203 checks now names the issue that delivers it, its release wave and its flag. All 33 routes had no owner before.
- **Widths.** The emulated route sweep covers 320, 360, 375, 390, 430, 768 and 1440 px, and its failures feed the map with a screenshot, severity, owner and retest command. This is Chromium on a local build, not a phone.
- **Home page.** Added a "Skip to content" link for keyboard users.
- **Audit reports.** Each page has one main heading instead of two.
- **Pricing notes (#542).** Removed figures about other companies that were written from memory without a source. Our own prices are unchanged.
- **Mobile report checks (#833).** Seven of the eight checks on the Reports and pricing pages now have a recorded result at five phone widths, in emulated Chromium. The eighth stays open, because no page shows a client's report yet. No capability becomes releasable by this.
- **Frames in the release map (#713).** All 203 checks now show their phone and desktop frames, way back and recovery case, taken from the coverage list. A difference between the two lists fails the test. 199 are designed in full, 4 in part, and none has been tested with people.
