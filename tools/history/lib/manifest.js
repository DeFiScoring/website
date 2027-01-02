// Reads tools/history/infra/manifest.v1.json (#1875). Used by the Worker and
// by scripts/history-infra-check.mjs, so both mean the same resources.

/** The Wrangler environment block that the manifest asks for. */
export function wanted(m, env) {
  const of = (type) => m.bindings.filter((b) => b.type === type);
  const shared = m.shared_services[env] ?? {};
  return {
    name: `${m.worker}-${env}`,
    workers_dev: false,
    preview_urls: false,
    routes: [],
    triggers: { crons: [] },
    vars: { HISTORY_ENVIRONMENT: env, ...m.vars },
    d1_databases: of("d1").map((b) => ({ binding: b.name, database_name: `${b.resource}-${env}` })),
    r2_buckets: of("r2").map((b) => ({ binding: b.name, bucket_name: `${b.resource}-${env}` })),
    queues: {
      producers: of("queue").map((b) => ({ binding: b.name, queue: `${b.resource}-${env}` })),
      consumers: of("queue").map((b) => ({
        queue: `${b.resource}-${env}`, dead_letter_queue: `${b.resource}-dlq-${env}`, ...m.queue_limits,
        ...(b.name === "HISTORY_BACKFILL" ? { max_concurrency: m.pools.backfill } : {}),
      })),
    },
    durable_objects: { bindings: of("durable_object").map((b) => ({ name: b.name, class_name: b.class })) },
    migrations: [{ tag: "v1", new_sqlite_classes: of("durable_object").map((b) => b.class) }],
    services: of("service").map((b) => ({ binding: b.name, service: shared[b.name] ?? `${b.resource}-${env}`, entrypoint: b.entrypoint })),
  };
}

const KIND = { d1: "d1", r2: "r2", queue: "queue", service: "svc" };
/** The identity a resource of this environment carries (the `cp_identity` table or `cp-identity` object of #257). */
export const identityOf = (b, env) => `${KIND[b.type]}:${env}/${b.resource}`;
