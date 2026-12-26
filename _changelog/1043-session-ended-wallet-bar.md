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
Found by answering 401, 403 and 503 on every signed-in page. The overview
score was fixed in #1234; these surfaces still read as empty:

- **Alerts:** delivery history, and the wallet and channel choices in the rule form.
- **Overview:** the protocol watchlist. A refusal said the backend was offline
  and showed this browser's cached copy. It now says why, shows no cached copy
  and takes no edits. A refused save says the change was not saved.
- **My Score:** the headline said nothing had been read on-chain for the wallet.
- **Portfolio:** when every balance read failed, the total was $0.00. It is now
  blank with the reason, and a refused fallback read is shown as a refusal.
- **Risk profiler:** failed community votes showed as "0/25".

The community votes script now loads only on the risk profiler, the one page
that shows the widget.

A dashboard page could miss the signed-in wallet when the session check
answered before `dashboard.js` had loaded. My Score then told a signed-in user,
or one whose session had ended, to sign in with their wallet. A signed-out
visitor could keep the wallet saved by the last session in that browser. Both
now follow the session, whichever loads first.

After signing in again without a reload, from another tab or with Back, the
overview, My Score, the portfolio and the risk profiler kept saying the session
had ended. They now reload for the account that is signed in. A server that
fails to answer does not sign anyone out.

On the Alerts page, "+ Add rule" and "+ Add channel" did nothing, because the
page loaded its script twice and each click was handled twice. Both forms open
again.

A page brought back with the browser's Back button no longer shows the previous
person's data. After signing out, or after someone else signed in, the
watchlist, the admin console and other pages kept what they had drawn. They now
load again. Signing out from the wallet menu also reloads the page.
- Signing out, or signing in as someone else, in one tab now starts the other
  open tabs again. Before, they kept showing the first person's data, and a
  change made there was saved to the second person's account.
