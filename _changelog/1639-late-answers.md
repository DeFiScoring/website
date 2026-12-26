## Unreleased — Research pages ignore an answer the reader has moved on from (#1639, #217, #218, #219, #220)

- **Fixed:** on the asset, comparison and changelog pages, pressing Back while a
  slower read was still running could replace the page with that read's answer:
  for example an earlier snapshot shown at the address of the current one. An
  answer for an older address is now dropped, as the asset index already did.
