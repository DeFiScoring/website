## Unreleased — Report tables can be read on paper and on a phone (#1666)

Short words and figures in a personal report's tables were split across lines:
"WET / H", "Sc / en / ar / io", and a loan-to-value of 0.64 as "0.6 / 4". On
paper and in PDF they now stay whole. In the preview on a phone, or beside the
composer on a desktop, each row is now a small card with its column names. A
very long name still wraps, so no table is wider than its page. The figures are
unchanged.

The printed report now says how many of your private notes it leaves out. They
stay in your own CSV and JSON files.

A long asset name or a very large figure no longer splits the status and time
beside it, or pushes a table off the page. Figures copied or read from a printed
PDF now come out as digits in every reader; some readers returned unknown
characters before.
