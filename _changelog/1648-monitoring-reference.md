## Unreleased — Monitoring values checked by a second implementation (#1648, #526, #521)

- **Fixed:** a monitoring value is compared with its limit exactly, and a shift between two values that differ only in far decimals is seen. A correction made after the reference window no longer changes that reference.
- **Added:** an independent Python reference for the monitoring indicators and the bridge and oracle dependency profiles. No limit is set.
