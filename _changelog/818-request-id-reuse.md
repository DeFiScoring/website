## Unreleased — A used request id cannot borrow another request's approval (#818)

- In the Risk Pro admin console, a control request that reused an earlier id
  got the earlier result, whoever sent it and whatever it asked for, with no
  audit row. Only an identical repeat now counts as a duplicate. Anything else
  is refused as `request_id_reused` and recorded. Production controls stay off.
