## Unreleased — A registry test no longer fails by chance (#349)

- `registry-lifecycle` checks that the public log holds no supply amount. It searched the whole entry for digits, and about 1.5% of the random observation ids contain them. It now compares the entry exactly, which also catches an amount under another name.
