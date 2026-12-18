## Unreleased — Route coverage sweep and eight UI fixes (#741, #742, #833; #1032–#1039)

- Admin console: the "Sign in required" lockout card no longer renders beside
  the console for signed-in administrators (`[hidden]` was outranked by
  `display: grid`). A signed-in account without admin rights is labelled
  "Signed in · no admin access" instead of "Not signed in" (#1032).
- Dashboard and admin prose links use the accent colour instead of the
  browser's default blue, which measured 2:1 on the dark surfaces (#1033).
- Dashboard layout and admin pages gain a "Skip to content" link as the
  first Tab stop. Before it, a keyboard user needed 15 Tab presses to reach
  page content (#1034).
- `/api/migration/`, the notes linked from `/api/`, is served by Pages
  instead of being forwarded to the API Worker, which answered a JSON 404. Any
  built page under an API prefix must now route to static (#1035).
- Wallet Scanner button contrast is 6.4:1 (was 3.16:1), and the page has one
  `h1`. Twelve dashboard pages and the home page stop naming the brand twice
  in their document title, and the site build now checks for this (#1036).
- Six placeholder-only form controls get accessible names (#1037). The
  badge URL wraps at 320 px (#1038). An asset link with no identifier now
  says so instead of quoting an empty string (#1039).
- `scripts/validation/route-coverage-sweep.cjs` loads every built route at
  320×568, 390×844 and 1440×900 under signed-out, member, Pro and admin
  fixtures. Results are in `docs/validation/route-coverage/`. These runs are
  emulated Chromium only, with no physical device or screen reader.
