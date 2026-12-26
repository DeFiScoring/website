## Unreleased — A shock no longer skips a debt whose asset is unknown (#851)

- Fixed: in a joint stress run, a loan that did not state which asset it owes was treated as unaffected by a debt shock, and could look safe. It is now listed as excluded, with the reason.
