## Unreleased — Links the site hands out all open a published page (#151, #230, #235)

- The concentration index now links to its explanation on the API page (`/api/#concentration-index`). It linked to a file the site does not publish.
- A saved view of the review queue is stored without a link until that page exists.
- `test/published-links.mjs` leaves out links in Worker modules that no route reaches yet, and names them. One remains: the version 2 deprecation policy.
