// Synthetic crashing suite (INT-008 fixture): throws after one check.
console.log("PASS  starts");
throw new Error("synthetic crash");
