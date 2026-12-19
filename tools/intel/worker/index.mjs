// intel-ingest Worker: deployable placeholder (INT-005, #1073).
//
// The ingestion endpoint itself is later work. Until it lands, this Worker
// refuses every request and leaves every queued message for retry, so a
// deploy of the infrastructure alone admits nothing. It imports nothing from
// worker/ (the production site Worker) and reads no secret.
export default {
  async fetch() {
    return new Response(JSON.stringify({ error: "not-implemented", detail: "intel ingestion is not enabled in this build" }), {
      status: 503,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  },
  async queue(batch) {
    batch.retryAll();
  },
};
