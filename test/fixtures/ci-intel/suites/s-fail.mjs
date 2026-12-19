// Synthetic failing suite (INT-008 fixture).
console.log("PASS  accepts a valid input");
console.log('FAIL  rejects an invalid input  →  {"got":1}');
console.log("1/2 s-fail checks passed");
process.exitCode = 1;
