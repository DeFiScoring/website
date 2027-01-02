## Unreleased — Node controller: closes what a second reading found (#1591, #1594, #259, #214, #257)

- A drain needs a reason. Without one it could not be stored, and every later
  save failed. Drains asked for together can no longer take the last spare.
- Operator notices are claimed one at a time. A slow sender no longer makes
  notices that were never sent count as "outcome unknown".
- Node manifests: an entry listed twice, a key written twice, or a file that is
  not an object now fails. Each could hide an active revoked credential.
- The dispatch gate refuses any credential, consumer, trigger or target that the
  reviewed manifest does not name.
- Migration `0086_ha_controller_guards.sql` (triggers only): a route keeps its
  chain, and a drain cannot be removed or renamed.
- Nothing in the Worker calls the controller or the notices yet.
