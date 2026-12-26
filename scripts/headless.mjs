import { run } from "node:test";

// Keep passing suites within the board's 64 KiB report limit.
process.exitCode = 1;
const files = process.argv.slice(2);
const results = run({ files, concurrency: 2 });
let passed = 0;
for await (const { type, data } of results) {
  if (type === "test:fail") {
    console.error(data.name, data.details.error);
  }
  if (type === "test:pass" && data.skip) {
    console.log("Skipped", data.name, data.skip);
  }
  if (type === "test:summary") {
    // The aggregate also counts empty files as passing processes.
    if (data.file) {
      passed += data.counts.passed;
      continue;
    }
    console.log("Passed tests:", passed, "Skipped:", data.counts.skipped, "Failed:", data.counts.failed);
    if (data.success && passed > 0) {
      process.exitCode = 0;
    } else if (!passed) {
      console.error("No passing tests. Explain missing coverage to the owner.");
    }
  }
}
