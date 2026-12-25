import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import * as yaml from "js-yaml";
import { pingHeartbeat } from "../scripts/attest-heartbeat.mjs";

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (error) { failed++; console.error(`FAIL  ${name}: ${error.message}`); }
}
const secret = "https://heartbeat.example/private-token";
await check("unset heartbeat makes no request and reports setup pending", async () => {
  assert.equal((await pingHeartbeat({ fetchImpl: () => { throw Error("must not fetch"); } })).state, "unconfigured");
  const run = spawnSync(process.execPath, ["scripts/attest-heartbeat.mjs"], { encoding: "utf8", env: { ...process.env, ATTEST_HEARTBEAT_URL: "" } });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /setup and missed-ping rehearsal are pending/);
});
await check("completion ping is bounded, uses GET and refuses redirects", async () => {
  const result = await pingHeartbeat({ url: secret, fetchImpl: async (url, options) => {
    assert.equal(url, secret); assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error"); assert.ok(options.signal instanceof AbortSignal);
    return new Response("ok");
  } });
  assert.deepEqual(result, { state: "sent" });
});
await check("non-success status fails", async () => {
  assert.equal((await pingHeartbeat({ url: secret, fetchImpl: async () => new Response("bad", { status: 503 }) })).state, "failed");
});
await check("timeouts and network errors fail without exposing the URL", async () => {
  const result = await pingHeartbeat({ url: secret, fetchImpl: async () => { throw Error(secret); } });
  assert.equal(result.state, "failed"); assert.ok(!JSON.stringify(result).includes("private-token"));
});
await check("invalid and non-HTTPS URLs never make a request", async () => {
  for (const url of ["bad", "http://example.com/token", "https://user:pass@example.com", "https://example.com/#token"]) {
    assert.equal((await pingHeartbeat({ url, fetchImpl: () => assert.fail("must not fetch") })).state, "failed");
  }
});
const workflow = yaml.load(fs.readFileSync(new URL("../.github/workflows/attest.yml", import.meta.url), "utf8"));
const steps = workflow.jobs.attest.steps;
await check("scheduled runs finish; only PR fixture runs can be cancelled", () => {
  assert.equal(workflow.concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
});
await check("heartbeat only follows scheduled completion with both evidence files uploaded", () => {
  const ping = steps.find((s) => s.name === "External attestation heartbeat");
  assert.equal(ping.env.ATTEST_HEARTBEAT_URL, "${{ secrets.ATTEST_HEARTBEAT_URL }}");
  for (const condition of ["!cancelled()", "github.event_name == 'schedule'", "steps.evidence-files.outcome == 'success'", "steps.evidence-upload.outcome == 'success'"]) assert.ok(ping.if.includes(condition));
  // A dispatched run pings only when the outside scheduler started it, on main.
  assert.ok(ping.if.includes("(github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.hourly && github.ref == 'refs/heads/main'))"));
  const guard = steps.find((s) => s.id === "evidence-files");
  assert.ok(guard.run.includes("test -s attestation.json && test -s evidence.json"));
  const upload = steps.find((s) => s.id === "evidence-upload");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.ok(steps.indexOf(guard) < steps.indexOf(upload) && steps.indexOf(upload) < steps.indexOf(ping));
});
await check("schedule, repeated outage and missing evidence findings fail the report step", () => {
  const report = steps.find((s) => s.name === "Release evidence");
  assert.match(report.run, /--fail-on schedule-unknown,schedule-not-observed,schedule-overdue,schedule-gap,attestation-unreachable-repeated,evidence-missing,evidence-unread/);
});
console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
