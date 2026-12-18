## Unreleased — Due evidence and expiring overrides reach the review queue every day (#235)

- A daily job, `review-queue`, now puts records that need a reviewer into the
  review queue:
  - an inclusion decision past its review-by date;
  - an override whose evidence is past its review-by date;
  - an override that expires within 14 days, while it still applies.
- Each cause is raised once. An item a reviewer has resolved or dismissed is
  not reopened the next day. A new review or expiry date is a new cause.
- Items and their history are stored by migration `0053_review_queue.sql`.
  Until that migration is applied, the job records that it skipped and
  writes nothing.
