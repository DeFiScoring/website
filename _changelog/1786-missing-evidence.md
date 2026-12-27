## Unreleased — Missing or contradictory evidence no longer reads as good (#1786, #512, #513, #529, #747, #749, #753, #758)

- A lending route is not admitted on a review or evidence with an unreadable or
  future date, nor after an upgrade on evidence older than that upgrade.
- Look-through leaves the whole amount unresolved when a verified and a disputed
  claim have no stated split. Shares outside 0 to 1 are refused, and a chain that
  is too long ends as unresolved.
- The cross-source price check says `partial` when some prints had nothing to be
  compared with.
- An offline result must state its run time and memory. Some git revisions are no
  longer mistaken for a Bitcoin address, and new-form addresses are now caught.
- Monitoring with unreadable times is uncertain, and copies of a request that
  disagree count as unknown.
