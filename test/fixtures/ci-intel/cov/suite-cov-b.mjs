// Synthetic suite for the INT-009 runner test: the other branch and half().
import { classify, half } from "../lib/sample.mjs";
let p = 0;
const check = (n, c) => { console.log((c ? "PASS  " : "FAIL  ") + n); if (c) p++; };
check("classify big", classify(50) === "big");
check("half of four", half(4) === 2);
console.log(`${p}/2 suite-cov-b checks passed`);
