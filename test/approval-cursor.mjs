/* The approval-scan cursor is durable in D1 (#145).
 *
 * Before: KV held the only copy, so a lost key re-bootstrapped the wallet at
 * the chain tip and silently skipped every approval since the last scan.
 * Now:
 *   - D1 job_checkpoints is the authority and KV a write-through cache;
 *   - a legacy KV-only cursor migrates to D1 once;
 *   - a KV loss resumes from D1;
 *   - two writers from the same read cannot both advance;
 *   - without the job-state tables the old KV path still works.
 * The end-to-end scan path stays covered by test/alerts.mjs.
 */
import { D1, KV } from "./d1.mjs";
import { readApprovalCursor, writeApprovalCursor, APPROVAL_CURSOR_JOB } from "../worker/handlers/cron.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const W = "0x" + "AB".repeat(20);
const kvKey = `apprcur:v1:ethereum:${W.toLowerCase()}`;

{
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV() };
  await env.DEFI_CACHE.put(kvKey, "1000");
  const a = await readApprovalCursor(env, "ethereum", W);
  const row = await env.HEALTH_DB.prepare("SELECT cursor FROM job_checkpoints WHERE job = ? AND partition_key = ?").bind(APPROVAL_CURSOR_JOB, `ethereum:${W.toLowerCase()}`).first();
  check("a legacy KV-only cursor is migrated to D1 once", a.value === 1000 && a.source === "kv_migrated" && row?.cursor === "1000", { a, row });

  await writeApprovalCursor(env, "ethereum", W, 1200, a);
  check("an advance writes D1 and mirrors KV", (await readApprovalCursor(env, "ethereum", W)).value === 1200 && await env.DEFI_CACHE.get(kvKey) === "1200");

  env.DEFI_CACHE = new KV(); // KV namespace lost or evicted
  const b = await readApprovalCursor(env, "ethereum", W);
  check("after a KV loss the cursor resumes from D1, not from the chain tip", b.value === 1200 && b.source === "d1", b);

  await env.DEFI_CACHE.put(kvKey, "5"); // a stale cache value
  check("D1 wins over a stale KV copy", (await readApprovalCursor(env, "ethereum", W)).value === 1200);

  const r1 = await writeApprovalCursor(env, "ethereum", W, 1300, b);
  const r2 = await writeApprovalCursor(env, "ethereum", W, 1250, b);
  check("two writers from the same read: one advances, the other keeps its hands off", r1 === true && r2 === false && (await readApprovalCursor(env, "ethereum", W)).value === 1300, { r1, r2 });
  check("the loser does not overwrite the KV mirror either", await env.DEFI_CACHE.get(kvKey) === "1300");

  const fresh = await readApprovalCursor(env, "ethereum", "0x" + "cd".repeat(20));
  check("a wallet never seen has no cursor (the caller bootstraps at the tip)", Number.isNaN(fresh.value) && fresh.durable === true, fresh);
}

{
  const env = { HEALTH_DB: { prepare() { throw new Error("no such table: job_checkpoints"); } }, DEFI_CACHE: new KV() };
  const orig = console.error; console.error = () => {};
  await env.DEFI_CACHE.put(kvKey, "777");
  const c = await readApprovalCursor(env, "ethereum", W);
  await writeApprovalCursor(env, "ethereum", W, 800, c);
  console.error = orig;
  check("without the job-state tables the old KV-only path still works", c.value === 777 && c.source === "kv" && await env.DEFI_CACHE.get(kvKey) === "800", c);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} approval-cursor checks passed`);
process.exit(failed.length ? 1 : 0);
