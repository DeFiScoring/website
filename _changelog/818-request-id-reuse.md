## Unreleased — A used request id cannot borrow another request's approval (#818)

- In the Risk Pro admin console, a control request that reused an earlier id
  got the earlier result, whoever sent it and whatever it asked for, with no
  audit row. Only an identical repeat now counts as a duplicate. Anything else
  is refused as `request_id_reused` and recorded. Production controls stay off.
- An elevation is compared as a point in time. An expired one written in another
  time zone, or an unreadable one, was accepted.
- An incident closes only with something affected, a replacement that differs
  from the original, and two different people on record.
- The network list is now the 25 networks of the recorded admission decision.
  15 of them were missing, and other names stood in their place.
- The node activation runbook and the source-operations rehearsal page are in
  the repository again. They had been merged into a branch that never landed.
