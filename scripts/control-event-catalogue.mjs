#!/usr/bin/env node
// Prints the value of CONTROL_EVENTS_CATALOGUE for the deployments the owner
// chose (docs/decisions/control-event-deployments.json, #508).
//   node scripts/control-event-catalogue.mjs --start-block <number>
// The first block is no default: take the newest final block of the day the
// collector is switched on. An older one makes past events look new to alerts.
// It prints only: it reads no network and sets nothing.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { catalogueProblems } from "../worker/lib/control-events-job.js";

export function catalogue(record, startBlock) {
  if (!Number.isSafeInteger(startBlock) || startBlock <= 0) throw new Error("--start-block: a positive block number is needed");
  const list = record.deployments.map(({ id, protocol, chain_id, address }) => ({ id, protocol, chain_id, address, start_block: startBlock }));
  const problems = catalogueProblems(list);
  if (problems.length) throw new Error(problems.join("; "));
  return list;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf("--start-block"), given = at > 0 ? process.argv[at + 1] : "";
  try {
    const record = JSON.parse(readFileSync(new URL("../docs/decisions/control-event-deployments.json", import.meta.url), "utf8"));
    console.log(JSON.stringify(catalogue(record, /^\d+$/.test(given ?? "") ? Number(given) : NaN)));
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
