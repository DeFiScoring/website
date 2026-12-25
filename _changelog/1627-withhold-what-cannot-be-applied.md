## Unreleased — More inputs are withheld instead of guessed (#1627, #119, #175, #178, #180)

- **Fixed:** the protocol score gives stability points only for a real seven-day change. Two history points must be about seven days apart and recent. A protocol with a short, broken or ended history can now score lower or have no score.
- **Fixed:** an asset model with a threshold that cannot be applied, an input dated in the future or a coverage that is not a number from 0 to 1, gives no rating. An override with no readable expiry keeps withholding.
- **Fixed:** the methodology page now states how long an unavailable or withheld protocol answer is kept (five minutes).
- The bands and error answers of the older score endpoints are now checked on every change.
