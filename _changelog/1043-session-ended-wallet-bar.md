## Unreleased — The wallet bar says when a session has ended (#1043)

- When a dashboard data call answers 401 while the session still looked
  live, the wallet bar stops showing the wallet, the plan badge, the usage
  meter and the wallet menu as signed in. It reads "Session ended", its button
  becomes "Sign in again" and returns to the same page, and one shared notice
  under the bar says the session has ended and nothing saved was deleted.
  Before, these pages said "Sign in to manage your watchlist" under a bar that
  still showed the wallet and PRO.
- `DefiAuth` exposes this as `snapshot().sessionExpired`,
  `isSessionExpired()` and a `defi:session-expired` window event. It observes
  `/api/` responses without changing them. A 401 under `/api/auth/` (a wrong
  sign-in code, say) is not an ended session, except one from
  `/api/auth/me`. Other failures (404, 5xx) are not either. A later `/api/auth/me` that
  answers signed in clears the state.
- Still open under #1043: the overview reports an ended session as "our
  sources did not answer".
