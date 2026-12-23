// #793. Isolated D1 and R2 operation counts and local timings over synthetic
// integer values. No deployment, remote bindings, account or Gateway.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const scales = { development: 10_000, initial: 100_000, medium: 300_000, high: 1_000_000 };
const partitionRows = 8192;
const queryRows = 128;
const samples = 40;
const schema = "CREATE TABLE projection (row_id INTEGER PRIMARY KEY, units INTEGER NOT NULL)";
const load = "INSERT INTO projection SELECT ? + CAST(key AS INTEGER), value FROM json_each(?)";
const totals = "SELECT COUNT(*) AS count, SUM(units) AS amount FROM projection WHERE row_id >= ? AND row_id < ?";
const key = (index) => `partition/${index}`;
const units = (index) => (index % 97) + 1;
const elapsed = (started) => +(performance.now() - started).toFixed(3);

function percentiles(times) {
  const sorted = times.toSorted((a, b) => a - b);
  return { p50_ms: sorted[Math.ceil(sorted.length * 0.50) - 1], p95_ms: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

async function readPartition(bucket, index) {
  const object = await bucket.get(key(index));
  assert.ok(object, `missing partition ${index}`);
  return { values: await object.json(), bytes: object.size };
}

async function readWindow(bucket, start) {
  const end = start + queryRows;
  let count = 0, amount = 0, bytes = 0, objects = 0;
  for (let i = Math.floor(start / partitionRows); i * partitionRows < end; i++) {
    const { values, bytes: size } = await readPartition(bucket, i);
    const offset = i * partitionRows;
    const window = values.slice(Math.max(0, start - offset), end - offset);
    count += window.length;
    amount += window.reduce((sum, n) => sum + n, 0);
    bytes += size;
    objects++;
  }
  return { count, amount, bytes, objects };
}

async function measure(rows) {
  const local = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, compatibilityDate: "2025-01-01",
    script: "export default { fetch() { return new Response('local only'); } }",
    d1Databases: { PROJECTION: "projection-local", RESTORE: "restore-local" },
    r2Buckets: ["PARTITIONS"],
    outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  try {
    const [db, restore, bucket] = await Promise.all([
      local.getD1Database("PROJECTION"), local.getD1Database("RESTORE"), local.getR2Bucket("PARTITIONS"),
    ]);
    await db.exec(schema);
    await restore.exec(schema);
    const partitions = Math.ceil(rows / partitionRows);
    let storedBytes = 0;
    for (let i = 0; i < partitions; i++) {
      const offset = i * partitionRows;
      const length = Math.min(partitionRows, rows - offset);
      const data = JSON.stringify(Array.from({ length }, (_, j) => units(offset + j)));
      storedBytes += Buffer.byteLength(data);
      await bucket.put(key(i), data);
      await db.prepare(load).bind(offset, data).run();
    }

    const d1Times = [], r2Times = [];
    let d1RowsRead = 0, r2BytesRead = 0, r2ObjectsRead = 0;
    for (let i = 0; i < samples; i++) {
      const start = (i * 7907 + partitionRows - 19) % (rows - queryRows + 1);
      const end = start + queryRows;
      let started = performance.now();
      const p = await db.prepare(totals).bind(start, end).all();
      d1Times.push(elapsed(started));
      started = performance.now();
      const r = await readWindow(bucket, start);
      r2Times.push(elapsed(started));
      const expected = Array.from({ length: queryRows }, (_, j) => units(start + j)).reduce((sum, n) => sum + n, 0);
      assert.deepEqual([p.results[0].count, p.results[0].amount, r.count, r.amount], [queryRows, expected, queryRows, expected]);
      d1RowsRead += p.meta.rows_read;
      r2BytesRead += r.bytes;
      r2ObjectsRead += r.objects;
    }

    const started = performance.now();
    for (let i = 0; i < partitions; i++) {
      const { values } = await readPartition(bucket, i);
      await restore.prepare(load).bind(i * partitionRows, JSON.stringify(values)).run();
    }
    const restoreMs = elapsed(started);
    const original = await db.prepare(totals).bind(0, rows).first();
    const rebuilt = await restore.prepare(totals).bind(0, rows).first();
    assert.equal(rebuilt.count, rows);
    assert.deepEqual(rebuilt, original);

    return {
      rows, partitions, stored_r2_bytes: storedBytes, samples, query_rows: queryRows,
      d1: { ...percentiles(d1Times), rows_read: d1RowsRead },
      r2: { ...percentiles(r2Times), objects_read: r2ObjectsRead, bytes_read: r2BytesRead },
      full_projection_rebuild_ms: restoreMs,
      reconciled_amount: rebuilt.amount,
    };
  } finally {
    await local.dispose();
  }
}

const results = {};
for (const [profile, rows] of Object.entries(scales)) results[profile] = await measure(rows);
console.log(JSON.stringify({ scope: "local Miniflare, synthetic", node: process.version, partition_rows: partitionRows, results }, null, 2));
