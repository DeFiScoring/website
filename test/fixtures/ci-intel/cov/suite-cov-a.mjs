// Synthetic suite for the INT-009 runner test: imports ../lib/sample.mjs in the sandbox.
import { classify } from "../lib/sample.mjs";
let p = 0;
const check = (n, c) => { console.log((c ? "PASS  " : "FAIL  ") + n); if (c) p++; };
check("classify small", classify(1) === "small");
check("repeated name", true);
check("repeated name", true);
const n = 2;
check(`computed ${n}`, true);
console.log(`${p}/4 suite-cov-a checks passed`);
