## Unreleased — Remove a sign-in method, sign out on every device (#255)

- The account page can remove Google or email sign-in while another method is
  linked (`DELETE /api/auth/identities/{provider}`). It needs a sign-in from
  the last 10 minutes and never removes the last method.
- "Sign out on every device" ends every session of the account
  (`POST /api/auth/sessions/revoke-all`). A failure is shown as a failure.

**Settings:** signed-in people saw "Sign in to your account", and "Open billing
portal" and "Sign out" could not be used. The page read a value the sign-in code
does not provide. It now follows the session.

**Account:** when a session ended while the page was open, it still said "You are
signed in", with no way to sign in again. It now says the session has ended and
offers the sign-in methods (#1043).
