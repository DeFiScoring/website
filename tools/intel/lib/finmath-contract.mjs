// Writes tools/intel/contracts/finmath.v1.json from tools/intel/lib/finmath.js
// (INT-043, #1111). The test suite fails if the file drifts from the module.
//   node tools/intel/lib/finmath-contract.mjs
import fs from "node:fs";
import { contract } from "./finmath.js";
const out = new URL("../contracts/finmath.v1.json", import.meta.url);
fs.writeFileSync(out, JSON.stringify(contract(), null, 2) + "\n");
console.log(`wrote ${out.pathname}`);
