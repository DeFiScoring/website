## Unreleased — /health names the Worker's own version (#1383)

- `/health` returns `version`, the Cloudflare version id of the Worker that answered, or `null` without the binding. The release evidence can then say which upload serves production when one commit was uploaded more than once. It takes effect at the next deploy. (#585)
