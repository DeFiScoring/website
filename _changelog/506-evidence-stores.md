## Unreleased — Storage for deployment evidence and loss events (#506)

- Migration `0051_deployment_evidence.sql` and `worker/lib/deployment-evidence-d1.js` store protocol deployments, control observations and audit records (#506). A change closes the old row and opens a new one, so a read as of a date returns what was known then. A control that nobody recorded reads `unknown`. Late evidence cannot make a retired deployment read as live again.
- Migration `0052_loss_events.sql` and `worker/lib/loss-events-d1.js` store external loss events, their revisions and subject reviews (#507). Nothing is edited or deleted. An unknown loss is stored as unknown, never as 0.
- The daily `review-queue` job queues a loss-event review once it passes its review-by date. It reads the review that was carried out last, so an older review entered late neither raises nor hides an item.
- `test/evidence-stores-workerd.mjs` runs both stores on local workerd D1 and checks that the test shim answers the same.
- No source is wired and both sets of tables start empty, apart from the taxonomy terms. No page, route or score reads them. Applying the migrations in production is a separate owner step.
- 0051 also refuses a deployment or audit row that is inserted already closed and overlaps the open one.
