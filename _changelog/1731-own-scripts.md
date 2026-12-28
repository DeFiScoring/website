## Unreleased — Third-party scripts come from this site (#1731)

- Chart.js, jsPDF, its table plugin, the icon library and ethers are served from
  `assets/vendor/`, with their licences. Browsers no longer ask jsDelivr or unpkg for them.
- The files are the ones of the published packages. Four are byte for byte what pages
  loaded before; Chart.js is the package's own build of the same version.
- The two libraries fetched on demand (the wallet library on the approvals page and the
  PDF library in the risk chat) now carry an integrity value. A changed file does not run, and the
  page says that it could not load.
- The site build fails if a vendored byte changes, a licence is missing, or any page or
  script loads a script from another site.
- No page has code inside it any more, except the frozen design prototypes. The scripts
  moved into files that the pages load anyway, or into one file for a page. The build fails
  if inline code comes back.
- A stricter response policy (`STRICT_CSP`) is written down and every main page is tested
  under it. It is not sent.
- The response policy itself is unchanged.
- `test/page-width.cjs` measures a page that is too wide again for up to a second: the chart library now loads in the test, and a chart needs a moment to follow a smaller screen. A page that stays too wide still fails.
