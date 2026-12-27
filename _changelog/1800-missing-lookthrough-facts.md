## Unreleased — A missing fact in the look-through is never read as a number (#1800, #783, #230)

- A wrapper, vault or bridge without a recorded conversion rate was treated as one for one. Its value now stays unresolved, with the reason.
- A vault holder who had not been read was counted as holding nothing. The look-through is now withheld, unless the holder list accounts for every share.
