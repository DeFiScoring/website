## Unreleased — A node's detail page opens for the built-in sources (#1590, #214, #244)

- The ids of the built-in sources hold a colon, for example `alchemy:ethereum`. The nodes page sends it encoded, and the route did not accept that, so the detail page of every built-in source would have failed.
- Nothing changes while `ADMIN_CONSOLE_READS_ENABLED` is not set.
