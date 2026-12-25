## Unreleased — Admin: the source enrollment reads are served (#244, #214)

- `GET /api/admin/nodes` and `GET /api/admin/nodes/{id}` now reach their handlers, so the page at `/admin/nodes/` can load. Before, it always showed an error. Both need `registry.read`.
- A database without the registry tables answers 503 `registry_unavailable`, not an empty list.
- Registering an endpoint and changing its state are still not served. No endpoint is enrolled and no traffic changes.
