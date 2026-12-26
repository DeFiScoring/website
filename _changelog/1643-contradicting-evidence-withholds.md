## Unreleased — Evidence against a rating now withholds it (#1643, #184, #179, #176, #174)

- **Fixed:** when accepted evidence contradicts a required part of a rating and nobody has resolved it, the rating is withheld. Before, the evidence was only shown beside the asset. Evidence or a review with no readable time is refused, so it cannot be overlooked.
- **Added:** rows in the ratings and compare lists say when an override applies (`overridden`). The details are on the asset's own page.
- **Fixed:** a rating cannot be published with a date before the time it describes.
- **Fixed:** public reasons for model changes may not contain keys, internal host names or IP addresses.
- The quantities contract is now 1.3.0: a coverage of 1 or 0 must agree with its counts, a date must exist, and a horizon must be longer than zero.
