// Synthetic suite killed by a signal (INT-008 fixture).
console.log("PASS  before the kill");
setTimeout(() => process.kill(process.pid, "SIGKILL"), 50);
