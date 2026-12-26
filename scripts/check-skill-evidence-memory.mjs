// Run with node --expose-gc scripts/check-skill-evidence-memory.mjs
import assert from "node:assert/strict";
import { skillEvidence } from "../src/desktop/skill-evidence.ts";

function heapBytes() {
  global.gc();
  return process.memoryUsage().heapUsed;
}

function load(count) {
  const evidence = skillEvidence(process.cwd(), "work", "memory-check");
  for (let i = 0; i < count; i++) {
    const lead = i % 2 === 0;
    // Materialize distinct flat strings so V8 cannot share repeated prefixes.
    const text = Buffer.alloc(48_000, String(i) + ":").toString("latin1");
    const item = {
      id: String(i),
      type: "agentMessage",
      phase: lead ? "final_answer" : "commentary",
      text,
    };
    const params = { threadId: lead ? "lead" : "child", item };
    evidence.observe({ method: "item/completed", params }, "lead");
  }
  return evidence;
}

function measureLive() {
  const evidence = load(1_000);
  const bytes = heapBytes();
  // Keep the observer reachable through the collection.
  assert.equal(typeof evidence.verify, "function");
  return bytes;
}

load(100);
const baseline = heapBytes();
const samples = [];
for (let cycle = 1; cycle <= 2; cycle++) {
  const live = measureLive() - baseline;
  const released = heapBytes() - baseline;
  samples.push({ cycle, live, released });
}
console.log({ node: process.version, baseline, samples });
// Allow GC noise well below the 24 MB contributed by either message class.
for (const { cycle, live, released } of samples) {
  assert.ok(live < 2_000_000, `Cycle ${cycle} retained ${live} bytes while observing`);
  assert.ok(released < 2_000_000, `Cycle ${cycle} retained ${released} bytes after release`);
}
