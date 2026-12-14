/* Admin backfill controls (#145): admin session only, audit entry per write,
 * pause effective at the next invocation. Through the real router on the
 * D1 shim, with a SIWE session for a synthetic key. Synthetic data only.
 */
import { D1, KV } from "./d1.mjs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { eip191Digest } from "../worker/lib/auth.js";
import worker from "../worker/index.js";
import { runBackfillTick } from "../worker/lib/backfill.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
globalThis.fetch = async () => new Response("offline fixture", { status: 503 });

const ORIGIN = "https://defiscoring.com";
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN };
const call = (path, init = {}) => worker.fetch(new Request(ORIGIN + path, { ...init, headers: { origin: ORIGIN, "content-type": "application/json", ...(init.headers || {}) } }), env, { waitUntil() {} });

const key = new Uint8Array(32).fill(47);
const addr = "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key, false).slice(1))).toString("hex").slice(-40);
const nonce = await (await call("/api/auth/nonce?address=" + addr)).json();
const msg = [
  "defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "",
  "Sign in to DeFi Scoring.", "", "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1",
  "Nonce: " + nonce.nonce, "Issued At: " + new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
].join("\n");
const sig = secp256k1.sign(eip191Digest(msg), key);
const signature = "0x" + Buffer.from(sig.toCompactRawBytes()).toString("hex") + (27 + sig.recovery).toString(16).padStart(2, "0");
const v = await call("/api/auth/verify", { method: "POST", body: JSON.stringify({ message: msg, signature }) });
const cookie = (v.headers.get("set-cookie") || "").split(";")[0];
const SPEC = { id: "hist-1", source_id: "fixture-prices", adapter: "fixture", partitions: ["a", "b"], pages_hint: 10, pages_per_invocation: 3 };

const anon = await call("/api/admin/backfill", { method: "POST", body: JSON.stringify(SPEC) });
check("signed out: plan refused", anon.status === 401 || anon.status === 403, anon.status);
const nonAdmin = await call("/api/admin/backfill", { method: "POST", body: JSON.stringify(SPEC), headers: { cookie } });
check("non-admin session: plan refused", nonAdmin.status === 403, nonAdmin.status);

await env.HEALTH_DB.prepare("UPDATE users SET is_admin = 1 WHERE primary_wallet = ?").bind(addr).run();
const dry = await (await call("/api/admin/backfill?dry_run=1", { method: "POST", body: JSON.stringify(SPEC), headers: { cookie } })).json();
check("dry run reports partitions and estimated calls without writing", dry.dry_run?.estimated_calls === 20 && (await call("/api/admin/backfill/hist-1", { headers: { cookie } })).status === 404, dry);

const badSpec = await call("/api/admin/backfill?dry_run=1", { method: "POST", body: JSON.stringify({ ...SPEC, pages_hint: -5, partitions: [...SPEC.partitions, SPEC.partitions[0]] }), headers: { cookie } });
const badBody = await badSpec.json();
check("a malformed spec is refused (400) with its reasons before any dry run, plan or audit row",
  badSpec.status === 400 && badBody.error === "invalid_spec" && badBody.reasons.includes("invalid_pages_hint") && badBody.reasons.includes("duplicate_partition"), badBody);

const plan = await call("/api/admin/backfill", { method: "POST", body: JSON.stringify(SPEC), headers: { cookie } });
check("admin can plan a backfill (201)", plan.status === 201, plan.status);
check("planning the same id again conflicts", (await call("/api/admin/backfill", { method: "POST", body: JSON.stringify(SPEC), headers: { cookie } })).status === 409);
const start = await (await call("/api/admin/backfill/hist-1/start", { method: "POST", headers: { cookie } })).json();
check("start moves planned → running", start.status === "running", start);
const pause = await (await call("/api/admin/backfill/hist-1/pause", { method: "POST", headers: { cookie } })).json();
check("pause moves running → paused", pause.status === "paused", pause);
const tick = await runBackfillTick(env, { adapters: { fixture: { id: "fixture", costPerPage: 1, async fetchObservations() { throw new Error("must not be called while paused"); } } }, now: Date.now() });
check("pause takes effect by the next invocation (no pages fetched)", tick.outcome === "skipped" && tick.pages === 0, tick);
const bad = await call("/api/admin/backfill/hist-1/start", { method: "POST", headers: { cookie } });
check("an invalid transition is refused with 409", bad.status === 409, bad.status);
const rep = await (await call("/api/admin/backfill/hist-1", { headers: { cookie } })).json();
check("the report lists every partition", rep.backfill?.status === "paused" && rep.backfill.partitions.length === 2, rep);
const audit = (await env.HEALTH_DB.prepare("SELECT action, target_id FROM admin_audit_log WHERE target_type = 'backfill' ORDER BY rowid").all()).results;
check("every write left an audit entry (plan, start, pause), and refusals none",
  audit.map((a) => a.action).join() === "backfill.plan,backfill.start,backfill.pause" && audit.every((a) => a.target_id === "hist-1"), audit);
{
  // #236 contract: an admin write whose audit row cannot be committed is not
  // reported as a success. Break the audit insert (a trigger that aborts it)
  // and resume: 503 audit_unavailable, and no backfill audit row appears.
  await env.HEALTH_DB.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT, 'fixture: audit store down'); END;");
  const r = await call("/api/admin/backfill/hist-1/resume", { method: "POST", headers: { cookie } });
  const body = await r.json();
  await env.HEALTH_DB.exec("DROP TRIGGER fail_audit");
  const n = (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM admin_audit_log WHERE action = 'backfill.resume'").first()).n;
  check("an audit write failure is a 503 audit_unavailable, not an unrecorded success", r.status === 503 && body.error === "audit_unavailable" && n === 0, { status: r.status, body, n });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} admin-backfill checks passed`);
process.exit(failed.length ? 1 : 0);
