// Preloaded into every suite by test/lib/run-summary.mjs (#593).
//
// The runner reads each suite through a pipe. When the runner is slow to read
// (a loaded machine, a long synchronous step), writes that do not fit in the
// pipe are queued inside the suite, and process.exit() throws that queue away:
// research-detail lost 491 of its 662 lines that way, with exit code 0.
// Blocking pipe writes make every console.log reach the runner before the next
// statement runs, so process.exit() can no longer discard output. This is the
// technique of the `set-blocking` package; the handle method is Node's own.
// It changes nothing when stdout is a file or a terminal.
for (const stream of [process.stdout, process.stderr]) {
  const handle = stream && stream._handle;
  if (handle && typeof handle.setBlocking === "function") handle.setBlocking(true);
}
