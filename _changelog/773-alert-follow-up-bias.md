## Unreleased — Alert follow-up study: any action can hide an event, and records hold no free text (#773)

- When anything was done after an alert and no event followed, the case is "possibly prevented". Before, only one kind of action was recognised and the rest counted as correct silence.
- Study records accept only listed values. Addresses, names, emails and free text are refused.
- Policies are compared on the cases they all decided, with one review budget and an interval for each rate.
- Synthetic cases only. No customer alert history is used.
