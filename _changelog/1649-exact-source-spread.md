## Unreleased — Values from several sources (#1649, #175)

- **Fixed:** two sources that differ by exactly the tolerance agree. Two sources with no stated tolerance are refused, where before they always agreed. An observation dated after the computation is not used. Nor is one whose date cannot be read. A source that gives two different values for the same time counts as conflicting, where before the first to arrive was used.
