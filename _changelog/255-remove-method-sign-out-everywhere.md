## Unreleased — Remove a sign-in method, sign out on every device (#255)

- The account page can remove Google or email sign-in while another method is
  linked (`DELETE /api/auth/identities/{provider}`). It needs a sign-in from
  the last 10 minutes and never removes the last method.
- "Sign out on every device" ends every session of the account
  (`POST /api/auth/sessions/revoke-all`). A failure is shown as a failure.
