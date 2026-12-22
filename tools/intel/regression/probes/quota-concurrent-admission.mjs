// INT-040 probe: concurrent quota consumption never admits more than the limit.
// Runs the real migrations on the in-memory D1 shim from the replayed tree.
export default async function probe({ load, input, treeDir }) {
  const { D1 } = await load("test/d1.mjs");
  const { consumeQuota, tierLimit } = await load("worker/lib/tiers.js");
  const db = new D1(treeDir + "/migrations");
  const env = { HEALTH_DB: db };
  await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)")
    .bind(input.user_id, "0x" + "0".repeat(39) + "1", 1767225600000, 1767225600000).run();
  const res = await Promise.all(Array.from({ length: input.concurrent }, () =>
    consumeQuota(env, input.user_id, input.tier, input.quota_key, 1)));
  const limit = tierLimit(input.tier, input.quota_key);
  return { limit, admitted: res.filter((r) => r.ok).length };
}
