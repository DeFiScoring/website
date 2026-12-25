## Unreleased — The Pages verifier waits for a new deployment to be routed (#552, #81)

- `scripts/verify-pages.mjs` no longer judges a deployment by the host's own 404 page. A new `*.pages.dev` address serves that page on every path until the deployment is routed. Run 51437847411 read it ten seconds after the upload and failed the release candidate for `89ee1cf5`. The page is now polled until the deadline, and a deployment that is never routed still fails.
- That page also passed two checks that expect a 404 (`not-found` and `internal-files`). It can no longer pass any check.
- A Pages release record now names the pushed commit when the build failed or was cancelled. It used to be written with an empty commit, which the release evidence report then could not read. `pages-finalize` refuses to write a record without a commit.
