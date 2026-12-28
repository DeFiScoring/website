## Unreleased — A figure whose licence or model was withdrawn no longer comes back (#1760, #754, #751, #195)

- The rebuilt chain of a published rating showed every input value and storage
  key, whatever the source's licence said. It now follows the licence in force:
  a value that may not be published is empty and says why, and the answer is not
  cached.
- The supply figures of bridged parts, listed beside a capitalization, follow
  their own source's licence too.
- Peers and comparisons no longer show the rating of a withdrawn model as current.
  At a past date it is marked as withdrawn.
- Answers for a past date or a snapshot were kept by caches for a day. They are now
  kept for five minutes, so a withdrawn figure cannot be served for longer.
- A licence with an end date clears nothing when the time cannot be read.
