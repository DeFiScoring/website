## Unreleased — The required check covers the Pages build (#1399)

- `CI verdict` now fails when a pull request breaks the Pages build, publishes a file outside the allowed list, or makes the Node and Jekyll builds differ. The browser job of `tests.yml` runs the same commands as `pages.yml`. (#572)
