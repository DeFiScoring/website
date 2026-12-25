## Unreleased — A paid plan that runs out stops hosted AI at once (#857)

The budget service for hosted AI now records when a paid period ends and checks
that date itself. When it passes, waiting reviews do not start, a running one
makes no further model call, and a weekly review pauses and gives its reserved
amount back. Before, this needed a separate message saying the plan had ended.

A new check tests each safeguard that keeps AI from being charged. Hosted AI is
still off, and nobody can be charged.
