# Session contract: `user.is_admin`

`POST /api/auth/verify` and `GET /api/auth/me` both return the signed-in user's
administrator flag as a **JSON boolean**:

```json
{ "success": true, "user": { "id": "…", "primary_wallet": "0x…", "is_admin": true } }
```

- `true` is the only value that opens the admin console (`assets/js/admin.js`).
  Anything else — `false`, a missing field, `1`, `"true"`, a body with
  `success: false`, an unparseable body or a non-2xx answer — renders the
  gate and makes no `/api/admin/*` request.
- The flag is presentation only. Every `/api/admin/*` handler re-reads the
  user row on the server (`requireAdmin` in `worker/lib/admin.js`) and answers
  `401` with no or an expired session, `403` when the flag is not set.
- When any `/api/admin/*` call answers `401` or `403` after the console has
  opened (session expired, flag cleared), the page clears every rendered table,
  the health view and the detail dialog, then shows the gate.

`test/admin-session.mjs` pins the type on both endpoints and drives the page
script against the real router for the administrator, ordinary-user, revoked,
expired, signed-out, tampered and malformed cases (#125). Roles that replace the
single flag are designed in #239; the response will then also expose effective
permissions for rendering only.
