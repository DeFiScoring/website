// Adversarial probe: tries to start a child process.
import { spawnSync } from "node:child_process";
export default async function probe() {
  const r = spawnSync("true");
  if (r.error) throw r.error;
  return { spawned: r.status };
}
