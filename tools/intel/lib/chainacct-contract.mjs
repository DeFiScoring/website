// Writes tools/intel/contracts/chainacct.v1.json from tools/intel/lib/chainacct.js
// (INT-045, #1113). The test suite fails if the file drifts from the module.
//   node tools/intel/lib/chainacct-contract.mjs
import fs from "node:fs";
import { contract } from "./chainacct.js";
const out = new URL("../contracts/chainacct.v1.json", import.meta.url);
fs.writeFileSync(out, JSON.stringify(contract(), null, 2) + "\n");
console.log(`wrote ${out.pathname}`);
