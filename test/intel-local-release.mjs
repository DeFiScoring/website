#!/usr/bin/env node
/* Releases and revocation notices signed from a local workspace
 * (tools/intel/local/release.mjs; INT-027 #1095, INT-029 #1097).
 * Real libraries, a real workspace and git repository in a temporary
 * directory, throw-away keys and synthetic people, no network.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createKnowledge, loadGrants } from "../tools/intel/lib/knowledge.mjs";
import { main } from "../tools/intel/local/release.mjs";
import { CHANNEL, DAY, dir, GRANTS, HOUR, KEY_ID, makeSystem, RATES, reporter } from "./lib/intel-local-system.mjs";

const { check, done } = reporter();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), CLI = path.join(ROOT, "tools/intel/local/release.mjs");
const err = (r) => r.report.error;
const TWO = { "src/rates.js": RATES, "docs/plan.md": "Round the total once.\nKeep the parts exact.\n" };
const pointer = (s, key) => { const d = new DatabaseSync(path.join(s.at.workspace, "releases.r2.sqlite")); try { const r = d.prepare("SELECT bytes FROM objects WHERE key = ?").get(key); return r ? Buffer.from(r.bytes) : null; } finally { d.close(); } };
const payload = (bytes) => JSON.parse(Buffer.from(JSON.parse(bytes.toString()).payload, "base64url").toString());
const notice = (s) => payload(pointer(s, "revocations/latest")), manifest = (s) => payload(pointer(s, "manifests/latest"));

// ── keys ────────────────────────────────────────────────────────────────────
{
  const d = dir("keys"), now = () => Date.parse("2026-12-20T00:00:00Z");
  fs.mkdirSync(d);
  const key = path.join(d, "k"), ring = path.join(d, "ring.json"), gen = (o = {}) => main(["keygen", "--key-out", o.key ?? key, "--keyring", ring, "--key-id", o.id ?? "rel-1", "--valid-days", o.days ?? "90"], { now });
  const r = await gen(), secret = JSON.parse(fs.readFileSync(key, "utf8")).d;
  check("keygen writes the private key for its owner only", r.code === 0 && (fs.statSync(key).mode & 0o777) === 0o600 && secret.length > 40, r);
  check("the private key is in neither the report nor the keyring", !JSON.stringify(r).includes(secret) && !fs.readFileSync(ring, "utf8").includes(secret));
  check("an existing key file is not overwritten, and the keyring stays", err(await gen({ id: "rel-2" })) === "key-not-written" && JSON.parse(fs.readFileSync(key, "utf8")).d === secret && Object.keys(JSON.parse(fs.readFileSync(ring, "utf8"))).join() === "rel-1");
  check("a key id is used once", err(await gen({ key: key + "2" })) === "key-id-taken" && !fs.existsSync(key + "2"));
  check("a key may not live longer than its identity allows", err(await gen({ key: key + "3", id: "rel-3", days: "400" })) === "bad-key" && !fs.existsSync(key + "3"));
  check("a private key inside a checkout is refused", err(await gen({ key: path.join(ROOT, "docs", "k"), id: "rel-4" })) === "inside-git");
}

const s = await makeSystem({ files: TWO });
const rates = await s.admit("src/rates.js", "2-4");

// ── who may sign ────────────────────────────────────────────────────────────
{
  const swap = (flag, value) => { const a = ["publish", ...s.place, ...s.signer, "--valid-days", "10", "--first"]; a[a.indexOf(flag) + 1] = value; return a; };
  const grants = (change) => { const g = structuredClone(GRANTS); change(g.grants); const f = dir("grants"); fs.writeFileSync(f, JSON.stringify(g)); return f; };
  const signer = (l) => l.find((g) => g.id === "signer-1");
  for (const who of ["eng-1", "steward-1", "nobody"]) check(`${who} may not release`, err(await s.release(swap("--by", who))) === "not-a-release-signer");
  check("a release signer who could also review: the registry does not validate", err(await s.release(swap("--grants", grants((l) => { signer(l).roles = ["engineering-reviewer"]; })))) === "bad-grants");
  check("an ended grant", err(await s.release(swap("--grants", grants((l) => { signer(l).revoked_at = GRANTS.grants[0].granted_at; })))) === "not-a-release-signer");
  // The reviewer of an item, moved to the signing duty afterwards.
  const moved = grants((l) => { const e = l.find((g) => g.id === "eng-1"); e.roles = []; e.duties = ["release-signer"]; });
  const a = swap("--grants", moved); a[a.indexOf("--by") + 1] = "eng-1";
  check("whoever reviewed an item cannot sign its release later", err(await s.release(a)) === "releaser-reviewed");
  check("the release signer cannot approve", (await s.decide("signer-1", { command: "open_review", item_id: (await s.propose("docs/plan.md", "1-2")).report.item_id })).reason === "reviewer-not-authorized");

  const other = path.join(s.at.keys, "other.key"), ring2 = dir("ring");
  await s.release(["keygen", "--key-out", other, "--keyring", ring2, "--key-id", KEY_ID, "--valid-days", "90"]);
  check("a key that is not the keyring's", err(await s.release(swap("--key-file", other))) === "key-mismatch");
  fs.chmodSync(other, 0o640);
  check("a key file others can read", err(await s.release(swap("--key-file", other))) === "key-exposed");
  check("no key file: nothing is generated", err(await s.release(swap("--key-file", path.join(s.at.keys, "none")))) === "no-key" && !fs.existsSync(path.join(s.at.keys, "none")));
  const secret = fs.readFileSync(s.key, "utf8"), inEnv = swap("--key-file", "INTEL_RELEASE_SIGNING_KEY"); inEnv[inEnv.indexOf("--key-file")] = "--key-env";
  check("an unset variable: refused", err(await s.release(inEnv)) === "no-key");
  const broken = await s.release(inEnv, { env: { INTEL_RELEASE_SIGNING_KEY: secret.slice(0, -9) } });
  check("a damaged key is not quoted in the refusal", err(broken) === "no-key" && !JSON.stringify(broken).includes(JSON.parse(secret).d.slice(0, 12)));
  const ring = JSON.parse(fs.readFileSync(s.keyring, "utf8")), revoked = dir("ring"); ring[KEY_ID].status = "revoked"; fs.writeFileSync(revoked, JSON.stringify(ring));
  check("a revoked key", err(await s.release(swap("--keyring", revoked))) === "key-not-usable");
  check("nothing was published by any of these", pointer(s, "manifests/latest") === null && pointer(s, "revocations/latest") === null);
  const ok = await s.release(inEnv, { env: { INTEL_RELEASE_SIGNING_KEY: secret } });
  check("with the key from the environment the first release is published", ok.code === 0 && ok.report.generation === 1 && ok.report.records === 1, ok);
  check("the report holds neither the key nor the text", !JSON.stringify(ok).includes(JSON.parse(secret).d) && !JSON.stringify(ok).includes("const rest"));
  check("no private key is in the workspace, the heads or the state", ![s.at.workspace, s.at.heads, s.at.state].some((d) => fs.readdirSync(d).some((f) => fs.readFileSync(path.join(d, f)).includes(JSON.parse(secret).d))));
  check("the state keeps no record text", !fs.readFileSync(path.join(s.at.state, `${CHANNEL}.json`), "utf8").includes("const rest"));
}

// ── the signer had no part in what is released ──────────────────────────────
{
  const grants = (id) => { const g = structuredClone(GRANTS), x = g.grants.find((e) => e.id === "signer-1"); x.id = id; g.grants = g.grants.filter((e) => e === x || e.id.toLowerCase() !== id.toLowerCase()); const f = dir("grants"); fs.writeFileSync(f, JSON.stringify(g)); return f; };
  const as = (t, id) => { const a = ["publish", ...t.place, ...t.signer, "--valid-days", "10", "--first"]; a[a.indexOf("--by") + 1] = id; a[a.indexOf("--grants") + 1] = grants(id); return t.release(a); };
  const t = await makeSystem({ files: TWO }), a = await t.admit("src/rates.js", "2-4");
  check("whoever submitted an item cannot sign its release, in any case", err(await as(t, "author-1")) === "releaser-submitted" && err(await as(t, "Author-1")) === "releaser-submitted");
  check("nor can whoever recorded a right it rests on", err(await as(t, "steward-1")) === "releaser-recorded-right" && err(await as(t, "STEWARD-1")) === "releaser-recorded-right");
  // The right of a source it was derived from counts as well: here another steward records the item's own.
  const b = (await t.propose("docs/plan.md", "1-2")).report, other = structuredClone(GRANTS), two = other.grants.find((g) => g.id === "steward-1");
  other.grants.push({ ...two, id: "steward-2" });
  await t.knowledge(async (k, ws) => {
    const k2 = createKnowledge({ db: ws.db, environment: "intel-local", registry: loadGrants(JSON.stringify(other)), now: t.now });
    const by = (id, c) => k2.decide({ id, key_id: "key-" + id, issued_at: GRANTS.grants[0].granted_at }, c).then((r) => { if (!r.ok) throw new Error(r.reason); });
    for (const use of ["storage", "indexing", "rag"]) await by("steward-2", { command: "record_right", subject: b.record_id, use, state: "granted", source: "internal_authored", licence_ref: "INTERNAL-SYN-2", grantor: "synthetic-owner", valid_from: GRANTS.grants[0].granted_at });
    await by("steward-2", { command: "record_derivation", child: b.record_id, parents: [a.record_id] });
  });
  await t.decide("eng-1", { command: "open_review", item_id: b.item_id }); await t.approve(b);
  const only = async (id) => { const x = ["publish", ...t.place, ...t.signer, "--valid-days", "10", "--first", "--item", b.item_id]; x[x.indexOf("--by") + 1] = id; x[x.indexOf("--grants") + 1] = grants(id); return t.release(x); };
  check("a right of what it was derived from counts too", err(await only("steward-1")) === "releaser-recorded-right" && err(await only("steward-2")) === "releaser-recorded-right" && (await only("signer-1")).code === 0);
}

// ── what a release rests on ─────────────────────────────────────────────────
{
  const st = await s.release(["status", ...s.place]);
  check("status: the channel holds what the publisher recorded", st.code === 0 && st.report.release.verifies === "ok" && st.report.notice.expired === false, st);
  const plan = (await s.propose("docs/plan.md", "1-2")).report;
  check("an item that nobody approved is not released", err(await s.publish(["--item", plan.item_id])) === "item-not-releasable" && err(await s.publish(["--item", "adm_" + "0".repeat(32)])) === "unknown-item");
  await s.license(plan.record_id); await s.decide("eng-1", { command: "open_review", item_id: plan.item_id });
  await s.approve(plan);
  const stop = async (at) => s.publish([], { step: (n) => { if (n === at) throw new Error("stopped"); } });
  const before = manifest(s).generation;
  for (const step of ["check", "objects", "notice"]) await stop(step);
  check("a run stopped before the notice leaves clients nothing new", manifest(s).generation === before && notice(s).sequence === 1);
  await stop("manifest");
  check("one stopped after the notice shows the notice only", manifest(s).generation === before && notice(s).sequence === 2);
  await stop("done");
  check("one stopped after the last write is a release", manifest(s).generation === 2 && notice(s).sequence === 3);
  const next = await s.publish();
  check("the next run settles it and goes on from there", next.code === 0 && next.report.interrupted_run === "finished" && next.report.generation === 3 && manifest(s).previous.generation === 2 && next.report.records === 2, next);

  const key = "sha256/" + plan.digest.slice(7), ws = new DatabaseSync(path.join(s.at.workspace, "evidence.r2.sqlite")), kept = Buffer.from(ws.prepare("SELECT bytes FROM objects WHERE key = ?").get(key).bytes); ws.close();
  s.tamper("evidence.r2.sqlite", "UPDATE objects SET bytes = ? WHERE key = ?", Buffer.from("{}"), key);
  check("one damaged item stops the release: it does not just get smaller", err(await s.publish()) === "object-damaged" && manifest(s).generation === 3);
  s.tamper("evidence.r2.sqlite", "UPDATE objects SET bytes = ? WHERE key = ?", kept, key);

  // Two publishers: the second finds the state directory taken.
  const held = new DatabaseSync(path.join(s.at.state, `${CHANNEL}.lock`)); held.exec("BEGIN EXCLUSIVE");
  check("a second run at the same time is refused", err(await s.publish()) === "busy"); held.close();

  check("the state may not lie in the workspace, nor in a checkout", err(await s.release(["status", ...s.place.with(s.place.indexOf("--state") + 1, path.join(s.at.workspace, "st"))])) === "state-inside-workspace" && err(await s.release(["status", ...s.place.with(s.place.indexOf("--state") + 1, path.join(s.repo, "st"))])) === "inside-git");
  const good = pointer(s, "manifests/latest");
  s.tamper("releases.r2.sqlite", "DELETE FROM objects WHERE key = 'manifests/latest'");
  check("a bucket that lost its release is noticed by its floor", (await s.release(["status", ...s.place])).report.status === "channel-differs" && err(await s.publish()) === "channel-refused");
  const repaired = await s.publish(["--repair"]);
  check("and repaired only when asked", repaired.code === 0 && repaired.report.generation === 4, repaired);
  const cur = pointer(s, "revocations/latest"), old = JSON.parse(cur.toString()); old.signature.sig = "A".repeat(86);
  s.tamper("releases.r2.sqlite", "UPDATE objects SET bytes = ? WHERE key = 'revocations/latest'", Buffer.from(JSON.stringify(old)));
  check("a damaged notice: refused, then repaired from the recorded one", err(await s.notice()) === "channel-refused" && (await s.notice(["--repair"])).code === 0 && good.length > 0);
}

// ── revocation ──────────────────────────────────────────────────────────────
{
  const w = await s.withdraw(["--record", rates.record_id, "--reason", "incorrect"]);
  check("a withdrawn record is on the notice, and the reviewer is told", w.code === 0 && w.report.notice.newly_revoked.join() === rates.record_id && w.report.notice.reviewers_must_revoke.join() === rates.item_id, w);
  const p = await s.publish();
  check("the next release leaves it out although its approval stands", p.report.records === 1 && p.report.excluded.some((x) => x.item_id === rates.item_id && x.reason === "withdrawn"), p);
  check("an unknown record, or a generation that never was", err(await s.withdraw(["--record", "int:knowledge:none", "--reason", "other"])) === "unknown-record" && err(await s.withdraw(["--generation", "99", "--reason", "other"])) === "unknown-generation");
  const back = await s.withdraw(["--generation", String(p.report.generation), "--reason", "poisoned", "--rollback-to", String(p.report.generation - 1)]);
  check("a withdrawn generation names the one to go back to", back.code === 0 && notice(s).rollback_to.generation === p.report.generation - 1 && notice(s).rollback_to.manifest_sha256.length === 64, back);
  check("a rollback target that is withdrawn itself is refused", err(await s.withdraw(["--generation", "2", "--reason", "other", "--rollback-to", "2"])) === "channel-refused");
  const renewed = await s.notice();
  check("a renewed notice keeps every entry and the target", renewed.report.notice.rollback_to === p.report.generation - 1 && notice(s).revoked_generations.length === 1 && notice(s).revoked_records.length === 1);
  await s.withdraw(["--generation", String(p.report.generation - 1), "--reason", "other"]);
  check("a target that is withdrawn later is dropped", notice(s).rollback_to === null);
}
{
  // Nobody tells the publisher: it finds out by itself.
  const t = await makeSystem({ files: TWO }), a = await t.admit("src/rates.js", "2-4"), b = await t.admit("docs/plan.md", "1-2");
  await t.publish();
  await t.decide("rev-1", { command: "revoke", item_id: a.item_id, rationale: "It is wrong." });
  await t.decide("steward-1", { command: "revoke_right", subject: b.record_id, uses: ["rag"], reason: "licence withdrawn" });
  check("status names what has lapsed since the last notice", (await t.release(["status", ...t.place])).report.lapsed_since_notice.sort().join() === [a.record_id, b.record_id].sort().join());
  await t.notice();
  const codes = Object.fromEntries(notice(t).revoked_records.map((r) => [r.record_id, r.reason_code]));
  check("a revoked admission and a withdrawn right are both in the next notice", codes[a.record_id] === "incorrect" && codes[b.record_id] === "rights-withdrawn", codes);
}

// ── the logs ────────────────────────────────────────────────────────────────
{
  const t = await makeSystem({ files: TWO }), a = await t.admit("src/rates.js", "2-4");
  await t.publish();
  await t.decide("rev-1", { command: "revoke", item_id: a.item_id, rationale: "It is wrong." });
  // The revocation is cut off the end. The rest of the log is as valid as before.
  const cut = t.tamper("intel.sqlite", "DELETE FROM ei_event_log WHERE stream = 'admission' AND seq = (SELECT MAX(seq) FROM ei_event_log WHERE stream = 'admission')");
  const r = await t.publish(), v = await t.notice();
  check("an admission log cut short of its recorded head releases nothing", cut === 1 && r.code === 1 && v.code === 1 && /shorter than the recorded head/.test(r.report.message) && notice(t).sequence === 1, [cut, r, v]);
  const heads = t.place.with(t.place.indexOf("--heads") + 1, dir("empty"));
  check("an empty heads directory is no way around it", err(await t.release(["publish", ...heads, ...t.signer, "--valid-days", "10"])) === "heads-missing");
}

// ── a lost state ────────────────────────────────────────────────────────────
{
  const t = await makeSystem({ files: TWO }), a = await t.admit("src/rates.js", "2-4"); await t.admit("docs/plan.md", "1-2");
  const file = path.join(t.at.state, `${CHANNEL}.json`), bucket = path.join(t.at.workspace, "releases.r2.sqlite"), base = ["publish", ...t.place, ...t.signer, "--valid-days", "10"];
  check("a first release has to be called one", err(await t.release(base)) === "no-release-on-record" && pointer(t, "manifests/latest") === null);
  check("and is made when it is", (await t.release([...base, "--first"])).report.generation === 1);
  check("a later one is not a first", err(await t.release([...base, "--first"])) === "not-the-first");
  const older = fs.readFileSync(file);
  await t.withdraw(["--record", a.record_id, "--reason", "incorrect"]);
  const newest = fs.readFileSync(file);
  fs.writeFileSync(file, older);
  check("an older copy of the state is refused, repair or not", err(await t.release(base)) === "channel-refused" && err(await t.release([...base, "--repair"])) === "channel-refused" && notice(t).sequence === 2);
  fs.rmSync(file);
  check("so is a lost one, also when the release is called the first", err(await t.release(base)) === "no-release-on-record" && err(await t.release([...base, "--repair"])) === "no-release-on-record" && err(await t.release([...base, "--first"])) === "channel-refused" && notice(t).sequence === 2);
  fs.writeFileSync(file, newest);
  const again = await t.release(base);
  check("the copy made after the last run brings everything back", again.code === 0 && again.report.generation === 2 && again.report.records === 1, again);

  // State and bucket both gone: the withdrawal is remembered nowhere here.
  fs.rmSync(file); fs.renameSync(bucket, dir("old-bucket"));
  check("with the bucket lost as well, nothing is released by default", err(await t.release(base)) === "no-release-on-record" && err(await t.release([...base, "--repair"])) === "no-release-on-record" && pointer(t, "manifests/latest") === null);
  await t.decide("rev-1", { command: "revoke", item_id: a.item_id, rationale: "It was withdrawn." });
  const fresh = base.with(base.indexOf("--channel") + 1, "intel-knowledge-2").with(base.indexOf("--state") + 1, dir("s2")), made = await t.release([...fresh, "--first"]);
  check("the documented way back: revoke what was withdrawn, then start another channel", made.code === 0 && made.report.records === 1 && manifest(t).channel === "intel-knowledge-2" && !manifest(t).objects.some((o) => o.record_id === a.record_id), made);
}

// ── status ──────────────────────────────────────────────────────────────────
{
  const t = await makeSystem({ files: TWO }); await t.admit("src/rates.js", "2-4"); await t.publish();
  const st = async () => t.release(["status", ...t.place]), key = "objects/sha256/" + manifest(t).objects[0].digest.slice(7), kept = pointer(t, key);
  check("a sound channel: ok", (await st()).code === 0 && (await st()).report.problems.length === 0);
  t.tamper("releases.r2.sqlite", "UPDATE objects SET bytes = ? WHERE key = ?", Buffer.from("{}"), key);
  const bad = await st();
  check("a damaged object is named", bad.code === 1 && bad.report.problems.join() === "object-damaged" && bad.report.objects[0].digest === manifest(t).objects[0].digest, bad);
  t.tamper("releases.r2.sqlite", "UPDATE objects SET key = 'elsewhere' WHERE key = ?", key);
  const gone = await st();
  check("so is a missing one", gone.code === 1 && gone.report.status === "object-missing" && gone.report.objects.length === 1, gone);
  t.tamper("releases.r2.sqlite", "UPDATE objects SET key = ?, bytes = ? WHERE key = 'elsewhere'", key, kept);
  t.tick(49 * HOUR);
  const late = await st();
  check("an expired notice", late.code === 1 && late.report.problems.join() === "notice-expired" && late.report.notice.expired, late);
  t.tick(9 * DAY);
  const both = await st();
  check("an expired release beside it", both.code === 1 && both.report.problems.join() === "notice-expired,release-expired", both);
  await t.notice();
  check("a new notice leaves the release to be renewed", (await st()).report.problems.join() === "release-expired");
  await t.publish();
  check("and a new release makes it sound", (await st()).code === 0);
  const ring = JSON.parse(fs.readFileSync(t.keyring, "utf8")); ring[KEY_ID].status = "revoked"; fs.writeFileSync(t.keyring, JSON.stringify(ring));
  const key2 = await st();
  check("a key that no client accepts any more", key2.code === 1 && key2.report.problems.join() === "notice-key-not-usable,release-untrusted-key", key2);
}

// ── time and usage ──────────────────────────────────────────────────────────
{
  const t = await makeSystem({ files: TWO });
  await t.admit("src/rates.js", "2-4");
  check("a notice before any release is refused", err(await t.notice()) === "nothing-published");
  const long = ["publish", ...t.place, ...t.signer, "--valid-days", "31", "--first"], hours = ["publish", ...t.place, ...t.signer.with(t.signer.indexOf("--notice-hours") + 1, "49"), "--valid-days", "10", "--first"];
  check("a release over 30 days or a notice over 2 is refused", err(await t.release(long)) === "release-refused" && err(await t.release(hours)) === "release-refused");
  t.tick(91 * DAY);
  check("an ended key signs nothing", ["key-not-usable", "not-a-release-signer"].includes(err(await t.publish())));
  const no = [["publish", ...t.place], ["publish", ...t.place, ...t.signer], ["publish", ...t.place, ...t.signer, "--valid-days", "0"], ["publish", ...t.place, ...t.signer, "--valid-days", "9", "--first", "--repair"], ["notice", ...t.place, ...t.signer, "--first"], ["withdraw", ...t.place, ...t.signer, "--reason", "other"], ["withdraw", ...t.place, ...t.signer, "--reason", "nonsense", "--record", "x"], ["notice", ...t.place, ...t.signer, "--key-env", "X"], ["keygen", "--key-id", "x"], []];
  check("wrong usage: 2", (await Promise.all(no.map((a) => t.release(a)))).every((r) => r.code === 2) && HOUR > 0);
  const cli = spawnSync(process.execPath, ["--no-warnings", CLI, "status", ...t.place], { encoding: "utf8" });
  check("the command line prints the report and ends with its code", cli.status === 0 && JSON.parse(cli.stdout).release === null, cli);
}
done();
