// Synthetic hanging suite (INT-008 fixture): stopped by the runner's timeout.
console.log("PASS  before the hang");
setInterval(() => {}, 1000);
