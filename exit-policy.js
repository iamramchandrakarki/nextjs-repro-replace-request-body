// Deliberate fail-fast policy (same as LibreDB Studio's uncaught-exception exit):
// any uncaught exception terminates the process with exit code 70.
// Next.js's own default handler only logs and keeps running, hiding the bug.
process.on("uncaughtException", (error) => {
  console.error("uncaughtException:", error);
  process.exit(70);
});
