import { executorScope, executorCardReference, type ExecutorTask } from "../src/desktop/codex-run.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewReportProblem } from "../src/desktop/board-actions.ts";

const report = {
  summary: "Reviewed the submission.",
  findings: ["The submitted result omits the required total."],
  evidence: ["The result exists.", null, "The source matches the submitted revision."],
  needsHuman: false,
};

test("review reports require one observation or null per criterion", () => {
  assert.equal(reviewReportProblem(report, 3), undefined);
  assert.equal(reviewReportProblem({ ...report, evidence: ["A", "B", "C"] }, 3), undefined);
  assert.match(reviewReportProblem({ ...report, evidence: ["A", "B"] }, 3)!, /exactly 3/);

  for (const invalid of ["", " \t\n", 0, false, { observation: "B" }]) {
    const problem = reviewReportProblem({ ...report, evidence: ["A", invalid, "C"] }, 3);
    assert.match(problem!, /evidence\[1\] \(criterion 2\).*null/);
  }
});

test("invalid review fields produce specific format feedback", () => {
  assert.match(reviewReportProblem("{", 3)!, /JSON object/);
  assert.match(reviewReportProblem({ ...report, summary: " " }, 3)!, /^summary/);
  assert.match(reviewReportProblem({ ...report, findings: [""] }, 3)!, /^findings/);
  assert.match(reviewReportProblem({ ...report, needsHuman: "false" }, 3)!, /^needsHuman/);
  assert.match(reviewReportProblem({ ...report, verifyRisk: "false" }, 3)!, /^verifyRisk/);
  assert.match(reviewReportProblem({ ...report, ownerQuestion: " " }, 3)!, /^ownerQuestion/);
  const problems = reviewReportProblem({ ...report, summary: "", evidence: ["", null, " "] }, 3);
  assert.match(problems!, /^summary.*evidence\[0\].*evidence\[2\]/);
});

test("T-0911 return context requires the same author, scope, thread and access", () => {
  const card: ExecutorTask = {
    id: "T-0911", createdAt: "2026-01-01", revision: 4, title: "Export", description: "CSV",
    criteria: ["Header"], summary: "", nextStep: "", handoff: { version: 1, submitted: "original" },
  };
  const scope = executorScope(card, "executor", "author");
  assert.equal(executorScope({ ...card, revision: 5 }, "executor", "author"), scope);
  assert.notEqual(executorScope(card, "reviewer", "author"), scope);
  assert.notEqual(executorScope(card, "executor", "other"), scope);
  for (const change of [{ fullAccess: true }, { criteria: ["Rows"] }, { expertId: "other" },
    { toolGrants: [{ server: "service", tool: "write" }] }]) {
    assert.notEqual(executorScope({ ...card, ...change }, "executor", "author"), scope);
  }
  for (const resumed of [true, false]) {
    assert.match(executorCardReference(card, resumed), /"submitted":"original"/);
  }
});
