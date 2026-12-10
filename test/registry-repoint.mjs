/* #152 gap: re-pointing an issuer/custodian relationship as one event.
 * Standalone: `node test/registry-repoint.mjs`. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { mintId } from "../worker/lib/ids.js";
import { createAsset, createEntity, addRelationship, relationshipsAsOf } from "../worker/lib/registry.js";
import { applyEvent } from "../worker/lib/registry-lifecycle.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const T0 = 1764000000000, DAY = 86400000;
const prov = (t, k, by = "steward:fixture") => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: by, evidenceLocator: `fixture:repoint#${k}`, evidenceHash: null });
const db = new D1(path.join(root, "migrations"));
const A = mintId("asset"), E1 = mintId("entity"), E2 = mintId("entity"), E3 = mintId("entity");
await createAsset(db, { id: A, validFrom: T0 }, prov(T0, "a"), { reason: "fixture", eventKey: "rp:a" });
for (const [i, e] of [E1, E2].entries()) await createEntity(db, { id: e, kind: "issuer", validFrom: T0 }, prov(T0, `e${i}`), { reason: "fixture", eventKey: `rp:e${i}` });
await addRelationship(db, { kind: "issued_by", fromId: A, toId: E1, validFrom: T0 }, prov(T0, "r"), { reason: "fixture", eventKey: "rp:r" });

const ev = (args, key = "rp:1", p = prov(T0 + 10 * DAY, "rp1")) => applyEvent(db, { op: "repoint-relationship", eventKey: key, reason: "issuer changed per filing", args, prov: p });
const args = { kind: "issued_by", fromId: A, oldToId: E1, newToId: E2, effectiveAt: T0 + 10 * DAY };
const r = await ev(args);
check("re-point applied", r.status === "applied", r);
const issuerAt = async (t, k = t) => (await relationshipsAsOf(db, A, { asOf: t, knownAt: k + 2000 })).relationships.filter((x) => x.kind === "issued_by").map((x) => x.to_id);
check("issuer before the effective time is the old entity", JSON.stringify(await issuerAt(T0 + 5 * DAY, T0 + 20 * DAY)) === JSON.stringify([E1]), await issuerAt(T0 + 5 * DAY, T0 + 20 * DAY));
check("issuer after the effective time is the new entity, only", JSON.stringify(await issuerAt(T0 + 15 * DAY)) === JSON.stringify([E2]), await issuerAt(T0 + 15 * DAY));
const evs = (await db.prepare("SELECT * FROM registry_events WHERE event_key LIKE 'rp:1%' ORDER BY event_key").all()).results;
const main = evs.find((e) => e.event_key === "rp:1");
check("one auditable event with before = old target and after = new target", main && main.op === "repoint-relationship" && JSON.parse(main.before_json).to_id === E1 && JSON.parse(main.after_json).to_id === E2, evs);
check("the new edge is recorded under the same key family (#1)", evs.length === 2 && evs[1].event_key === "rp:1#1", evs.map((e) => e.event_key));
check("replaying the event is a no-op", (await ev(args)).status === "no-op");
check("re-pointing from an edge that is no longer current is refused", (await ev(args, "rp:2")).status === "rejected-conflict");
check("re-pointing to an unregistered entity is refused", (await ev({ ...args, oldToId: E2, newToId: E3, effectiveAt: T0 + 20 * DAY }, "rp:3")).status === "rejected-conflict");
check("a kind other than issued_by/custodied_by is refused", await ev({ ...args, kind: "wraps" }, "rp:4").then(() => false, () => true));
check("an effective time before the old edge began is refused", (await ev({ ...args, oldToId: E2, newToId: E1, effectiveAt: T0 + DAY }, "rp:5")).status === "rejected-conflict");
check("a re-point without a reason is refused for missing evidence", (await applyEvent(db, { op: "repoint-relationship", eventKey: "rp:6", reason: "", args: { ...args, oldToId: E2, newToId: E1, effectiveAt: T0 + 30 * DAY }, prov: prov(T0 + 30 * DAY, "rp6") })).status === "rejected-missing-evidence");
const back = await ev({ kind: "issued_by", fromId: A, oldToId: E2, newToId: E1, effectiveAt: T0 + 30 * DAY }, "rp:7", prov(T0 + 30 * DAY, "rp7"));
check("re-pointing back later is a second event, history kept", back.status === "applied" && JSON.stringify(await issuerAt(T0 + 15 * DAY, T0 + 40 * DAY)) === JSON.stringify([E2]) && JSON.stringify(await issuerAt(T0 + 35 * DAY)) === JSON.stringify([E1]));

/* ---------- S04-014: a custodian re-point leaves sibling relationships untouched ---------- */
{
  const B = mintId("asset"), I = mintId("entity"), C1 = mintId("entity"), C2 = mintId("entity"), C3 = mintId("entity");
  await createAsset(db, { id: B, validFrom: T0 }, prov(T0, "b"), { reason: "fixture", eventKey: "cs:b" });
  await createEntity(db, { id: I, kind: "issuer", validFrom: T0 }, prov(T0, "ci"), { reason: "fixture", eventKey: "cs:i" });
  for (const [i, c] of [C1, C2, C3].entries()) await createEntity(db, { id: c, kind: "custodian", validFrom: T0 }, prov(T0, `cc${i}`), { reason: "fixture", eventKey: `cs:c${i}` });
  await addRelationship(db, { kind: "issued_by", fromId: B, toId: I, validFrom: T0 }, prov(T0, "bi"), { reason: "fixture", eventKey: "cs:ri" });
  await addRelationship(db, { kind: "custodied_by", fromId: B, toId: C1, validFrom: T0 }, prov(T0, "b1"), { reason: "fixture", eventKey: "cs:r1" });
  await addRelationship(db, { kind: "custodied_by", fromId: B, toId: C2, validFrom: T0 }, prov(T0, "b2"), { reason: "fixture", eventKey: "cs:r2" });
  const rows = () => db.db.prepare("SELECT * FROM registry_relationships WHERE from_id = ? ORDER BY id").all(B);
  const before = rows();
  const evBefore = db.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n;
  const r = await applyEvent(db, { op: "repoint-relationship", eventKey: "cs:rp", reason: "custodian changed per attestation",
    args: { kind: "custodied_by", fromId: B, oldToId: C1, newToId: C3, effectiveAt: T0 + 10 * DAY }, prov: prov(T0 + 10 * DAY, "csrp") });
  check("S04-014: custodian re-point applied", r.status === "applied", r);
  const after = rows();
  const same = (x) => JSON.stringify(before.find((y) => y.id === x.id)) === JSON.stringify(x);
  check("S04-014: the issuer and the other custodian edge are byte-identical rows", after.filter((x) => x.to_id === I || x.to_id === C2).every(same) &&
    after.filter((x) => x.to_id === I || x.to_id === C2).length === 2, after);
  check("S04-014: only the re-pointed edge is closed, and one new edge opened", after.length === before.length + 1 &&
    after.filter((x) => before.some((y) => y.id === x.id) && !same(x)).map((x) => x.to_id).join() === C1 && after.filter((x) => !before.some((y) => y.id === x.id)).map((x) => x.to_id).join() === C3, after);
  const added = db.db.prepare("SELECT event_key, op FROM registry_events WHERE id > (SELECT MAX(id) - ? FROM registry_events) ORDER BY id").all(db.db.prepare("SELECT COUNT(*) n FROM registry_events").get().n - evBefore);
  check("S04-014: the events written belong to this re-point only", added.length >= 1 && added.every((e) => e.event_key.startsWith("cs:rp")) && added.filter((e) => e.op === "repoint-relationship").length === 1, added);
  const at = async (t) => (await relationshipsAsOf(db, B, { asOf: t, knownAt: T0 + 40 * DAY })).relationships.map((x) => `${x.kind}:${x.to_id}`).sort();
  check("S04-014: as of before, issuer + C1 + C2; after, issuer + C2 + C3", JSON.stringify(await at(T0 + 5 * DAY)) === JSON.stringify([`custodied_by:${C1}`, `custodied_by:${C2}`, `issued_by:${I}`].sort()) &&
    JSON.stringify(await at(T0 + 15 * DAY)) === JSON.stringify([`custodied_by:${C2}`, `custodied_by:${C3}`, `issued_by:${I}`].sort()), { b: await at(T0 + 5 * DAY), a: await at(T0 + 15 * DAY) });
}

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} registry-repoint checks passed`);
process.exit(failed.length ? 1 : 0);
