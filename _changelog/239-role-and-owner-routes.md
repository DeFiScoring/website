## Unreleased — Routes for staff roles and the owner's lifecycle, off by default (#239, #240, #243)

- Granting, changing and revoking a staff role, the first-owner ceremony and owner recovery can be reached through the Worker once `ADMIN_ROLES_API_ENABLED` is `"true"`. Until then the paths answer 404, as before.
- The switch grants nothing: `AUTHZ_MODE` still decides who may act, the ceremony needs its nominee and a wallet confirmation, and recovery answers 503.
- Fixed: someone without the permission could tell whether a role assignment id exists. They now get the same 403 either way.
- Changing requests are limited to 30 a minute from one address.
- A mistyped `AUTHZ_MODE` now refuses every admin action. It used to fall back to the admin flag. `node scripts/security-config.mjs` checks this and the other four owner security settings before they are used.
