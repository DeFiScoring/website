## Unreleased — Node endpoints reach traffic only through shadow (#214)

- An endpoint could move from `registered` or `verifying` straight to
  `canary` once its network and genesis matched, skipping the shadow period
  the activation path requires. `updateEndpoint` now refuses that move
  (`enrollment_shadow_required`) and refuses `serving` from anything but
  `canary` (`enrollment_canary_required`).
- Migration `0054_enrollment_transitions.sql` adds the same rule as database
  triggers. It has not been applied to any deployed database; that is an
  owner action. Quarantine and other moves out of traffic are unchanged.
