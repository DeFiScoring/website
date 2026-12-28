// Test only: one run of the real sync command in its own process, stopped with
// SIGKILL before the nth call of one kind of file operation inside the client's
// directory. Options come as JSON on argv[2]: { argv, now, op?, nth? }.
import fs from "node:fs";
import path from "node:path";
import { main } from "../../../../tools/intel/local/sync.mjs";

const { argv, now, op, nth } = JSON.parse(process.argv[2]);
const root = argv[argv.indexOf("--root") + 1] + path.sep, ours = new Set();
let n = 0;
for (const f of ["openSync", "writeFileSync", "fsyncSync", "closeSync", "renameSync", "linkSync", "rmSync", "mkdirSync"]) {
  const real = fs[f];
  fs[f] = (...a) => {
    const mine = typeof a[0] === "number" ? ours.has(a[0]) : (String(a[0]) + path.sep).startsWith(root);
    if (mine && f === op && ++n === nth) process.kill(process.pid, "SIGKILL");
    const r = real(...a);
    if (mine && f === "openSync") ours.add(r); else if (f === "closeSync") ours.delete(a[0]);
    return r;
  };
}
const r = await main(argv, { now: () => now });
process.stdout.write(JSON.stringify(r) + "\n");
