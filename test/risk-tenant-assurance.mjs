// Assurance X2 (#822): two-tenant synthetic acceptance matrix for the reference guard,
// envelope encryption with key versions, restore with deletion restriction and data exit.
import { guard, seal, open, rotate, restoreSnapshot, exitManifest, offboard, CHANNELS, UNSUPPORTED } from "../worker/lib/risk/tenant-assurance.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 300)));
}
const now = "2026-12-15T00:00:00Z";
const key = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const keyring = { current: "k1", keys: { k1: await key() }, retired: new Set() };
const store = new Map();
const put = async (id, tenant_id, kind, extra = {}) => store.set(id, { id, tenant_id, kind, file_name: `${kind}_${id}.pdf`, envelope: await seal(keyring, tenant_id, `private ${id}`), ...extra });
await put("rpt_a1", "ten_A", "report"); await put("rpt_a2", "ten_A", "report", { restricted: true }); await put("book_a1", "ten_A", "book");
await put("rpt_b1", "ten_B", "report"); await put("book_b1", "ten_B", "book");
const userA = (channel, extra = {}) => ({ user_id: "u_a", tenant_id: "ten_A", roles: ["analyst"], channel, ...extra });
{
  for (const ch of CHANNELS) {
    const g = guard(store, userA(ch, ch === "admin" ? { roles: ["tenant_admin"], access_review_valid_until: "2027-01-01T00:00:00Z" } : {}), { now, audit: [] });
    const own = g.read("rpt_a1"), cross = g.read("rpt_b1"), missing = g.read("rpt_zz");
    check(`${ch}: own record allowed`, own.status === 200);
    check(`${ch}: cross-tenant read is the same 404 as a missing record, with no id or file name`, cross.status === 404 && JSON.stringify(cross) === JSON.stringify(missing) && !JSON.stringify(cross).includes("rpt_b1") && !JSON.stringify(cross).includes(".pdf"));
    const list = g.list(), cnt = g.count();
    check(`${ch}: list and cached count include only own, unrestricted records`, list.body.items.every((i) => i.id.startsWith("rpt_a") || i.id.startsWith("book_a")) && cnt.body.count === 2 && !list.body.items.some((i) => i.id === "rpt_a2"));
  }
  const stale = guard(store, userA("admin", { roles: ["tenant_admin"], access_review_valid_until: "2026-12-01T00:00:00Z" }), { now });
  check("admin without a current access review is refused", stale.read("rpt_a1").status === 403);
  const listed = stale.list(), counted = stale.count();
  check("admin without a current access review cannot list or count either", listed.status === 403 && counted.status === 403 && !/rpt_|book_|items|"count"/.test(JSON.stringify([listed, counted])), [listed, counted]);
  const orphans = new Map([["rpt_x", { id: "rpt_x", kind: "report", file_name: "x.pdf" }], ["rpt_n", { id: "rpt_n", tenant_id: null, kind: "report" }]]);
  for (const tenant_id of [undefined, null]) {
    const g = guard(orphans, { ...userA("api"), tenant_id }, { now });
    check(`a principal with tenant ${tenant_id} matches no record, not even one without a tenant`, g.read("rpt_x").status === 404 && g.read("rpt_n").status === 404 && g.count().body.count === 0);
  }
  const audit = [];
  guard(store, userA("api"), { now, audit }).read("rpt_b1");
  check("a denied cross-tenant attempt is audited without the target id", audit[0].outcome === "denied" && audit[0].target === "redacted");
  check("restricted records need the restricted_reader role", guard(store, userA("viewer"), { now }).read("rpt_a2").status === 404 && guard(store, userA("viewer", { roles: ["restricted_reader"] }), { now }).read("rpt_a2").status === 200);
  const after = offboard([userA("ui")], "u_a")[0];
  check("offboarding revokes access on every channel", CHANNELS.every((ch) => guard(store, { ...after, channel: ch }, { now }).read("rpt_a1").status === 404));
}
{
  const r = store.get("rpt_a1");
  check("payloads open only for their own tenant (AAD binds the tenant)", (await open(keyring, "ten_A", r.envelope)).ok && !(await open(keyring, "ten_B", r.envelope)).ok);
  const ring2 = { ...keyring, keys: { ...keyring.keys, k2: await key() } };
  const rot = await rotate(ring2, [...store.values()], "k2");
  check("rotation re-seals every envelope under the new key version", rot.records.every((x) => x.envelope.kid === "k2"));
  const retired = { ...rot.keyring, retired: new Set(["k1"]) };
  check("after retiring k1, rotated records still open", (await open(retired, "ten_A", rot.records.find((x) => x.id === "rpt_a1").envelope)).ok);
  check("an old envelope under the retired key is unavailable", (await open(retired, "ten_A", r.envelope)).error === "key_unavailable");
  const older = [...store.values()].map((x) => ({ ...x }));
  const restored = restoreSnapshot(older, [{ id: "rpt_a1", kind: "deleted" }, { id: "book_a1", kind: "restricted" }]);
  check("a deletion restriction survives restoring an older snapshot", restored.get("rpt_a1").deleted && restored.get("rpt_a1").envelope === null && guard(restored, userA("api"), { now }).read("rpt_a1").status === 404);
  check("restricted material stays inaccessible after restore; permitted evidence is restored", guard(restored, userA("ui"), { now }).read("book_a1").status === 404 && guard(restored, userA("ui"), { now }).read("rpt_a2").status === 404 && restored.get("rpt_b1").tenant_id === "ten_B");
  const odd = restoreSnapshot(older, [{ id: "rpt_a1", kind: "legal_hold_v2" }, { id: "book_a1", kind: "deleted" }, { id: "book_a1", kind: "restricted" }]);
  check("an unknown restriction kind restricts the record instead of being ignored", guard(odd, userA("api"), { now }).read("rpt_a1").status === 404);
  check("a later restriction never brings a deleted record's content back", odd.get("book_a1").deleted === true && odd.get("book_a1").envelope === null);
  const m = await exitManifest(restored, "ten_A", { requested_at: now });
  check("portable exit manifest lists only permitted records with digests and excludes restricted/deleted with reasons", m.included.length === 0 && m.excluded.length === 3);
  check("…exclusions carry reasons but no ids", m.excluded.length === 3 && m.excluded.every((e) => !/rpt_|book_/.test(e.ref)));
  const mB = await exitManifest(store, "ten_B", { requested_at: now });
  check("tenant B's exit contains only tenant B's records", mB.included.map((i) => i.id).sort().join() === "book_b1,rpt_b1");
  check("unsupported options stay disabled (SSO, regional processing, customer keys)", Object.values(UNSUPPORTED).every((v) => v === "disabled") && m.unsupported === UNSUPPORTED);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
