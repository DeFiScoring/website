## Unreleased — A price check that was not made is never shown as made (#1825, #512)

- A return series is refused when a registry edge cannot be read or applied: another shape, an unknown kind, a split, a merger or a loop. Such edges were skipped and the check was reported as evaluated.
- A repeated-price check with no neighbouring print, and a turnover check on a negative volume, are reported as not made. A print with an unreadable time is counted.
- A built series can no longer be changed before a feature reads it.
