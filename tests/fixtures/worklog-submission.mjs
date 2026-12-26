import assert from "node:assert/strict";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export async function submitWithWorklogFailure(root, url, headers, outcome) {
  async function call(name, args) {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return JSON.parse((await response.json()).result.content[0].text);
  }

  const summary = "Проверка отчёта завершена.";
  const submitted = await call("task_record_result", {
    action: "submit",
    input: { token: process.env.FIXTURE_PREVIEW, noChanges: true, summary, checks: ["Отчёт проверен."] },
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.data.status, "review");
  if (outcome === "write-failure") {
    const path = join(root, ".tasks", "worklog");
    renameSync(path, path + "-offline");
    try {
      writeFileSync(path, "blocked", { flag: "wx" });
      const reply = await call("worklog_record", {
        language: "ru",
        entries: [{
          title: "Исполнитель проверил отчёт", context: ["Проверка сдачи."],
          timeline: [{ time: null, items: [summary] }], changes: ["Сдан отчёт."],
          decisions: ["Сохранить итог."], checks: ["Проверено содержимое."], next_steps: ["Ревью."],
        }],
      });
      assert.equal(reply.error.code, "WORKLOG_WRITE_FAILED");
    } finally {
      unlinkSync(path);
      renameSync(path + "-offline", path);
    }
  }

  // Model the provider following the current submission receipt, including the old fallback.
  if (!submitted.worklog?.includes("Keep missing Worklog tools and write failures out of the final reply unless asked")) {
    return summary + "\n\nWorklog не записан: встроенный инструмент mcp__ai_taskboard__worklog_record недоступен.";
  }
  return summary;
}
