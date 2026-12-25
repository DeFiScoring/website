## Unreleased — Research pages: larger touch targets, no sideways scroll on tablets (#1443, #139)

- Citation, methodology and rating-detail links are at least 24px tall, and the compare checkbox is 24px square. axe-core finds no small targets on the research pages (was 76).
- The ranking and comparison tables become cards below 900px (was 760px). The ranking was wider than a 768px tablet.
- The browser matrix checks every view for sideways scroll at 320px and 768px too. Two exemptions for problems that no longer happen are removed.
