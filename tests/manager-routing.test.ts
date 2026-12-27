import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { changeTask, createTask } from "../src/cli/tasks.ts";
import { managerRoute, routeActionAllowed, routeKey, routeTargetMatches } from "../src/desktop/manager-routing.ts";
import { projectIdentity } from "../src/desktop/project-tabs.ts";

const route = {
  id: randomUUID(),
  created: Date.now(),
  draft: "#Вторая доска/T-0001: Добавь комментарий «Готово»",
  name: "Вторая доска",
  task: "T-0001",
  target: process.cwd(),
  targetIdentity: projectIdentity(process.cwd()),
};

test("only a direct address with a literal task number selects a manager", () => {
  for (const number of ["1", "0001x", "1e03", "+001", "0x01", "01.0"]) {
    assert.equal(managerRoute("#Вторая доска/T-" + number + ": Запусти")?.validTask, false);
  }
  for (const name of ["../Board", "C:\\Board", "dir/Board"]) {
    assert.equal(managerRoute("#" + name + "/T-0001: Запусти")?.validName, false);
  }
  for (const prefix of ["> ", "Quote 1:\n", "Обсудим ", "«"]) {
    assert.equal(managerRoute(prefix + route.draft), undefined);
  }
  assert.equal(managerRoute("#Вторая доска/T-0001")?.action, undefined);
  assert.equal(managerRoute(route.draft)?.action, "Добавь комментарий «Готово»");
  assert.ok(routeTargetMatches(process.cwd(), route));
  assert.equal(routeTargetMatches(process.cwd(), { ...route, targetIdentity: "changed" }), false);
  assert.notEqual(routeKey(route), routeKey({ ...route, draft: route.draft + "!" }));
});

test("a routed write requires the same card and a numeric revision", () => {
  const input = { id: route.task, revision: 1 };
  for (const revision of ["1e0", "1a", "1", 1.5, null]) {
    assert.equal(routeActionAllowed(route, "task_comment", { ...input, revision }), false);
  }
  for (const extra of [{ id: "T-0002" }, { project: "." }, { root: ".." }, { path: "/" }]) {
    assert.equal(routeActionAllowed(route, "task_comment", { ...input, ...extra }), false);
  }
  assert.equal(routeActionAllowed(route, "task_accept", input), false);
  assert.equal(routeActionAllowed(route, "task_comment", input), true);
});

test("the same routed comment cannot be committed twice even with a stale revision", () => {
  const task = createTask(route.task, { title: "Проверка", tags: ["QA"] });
  const input = { revision: task.revision, actor: "manager", text: "Готово", managerRequestId: route.id };
  const changed = changeTask(task, "comment", input);
  assert.equal(changed.history.at(-1)?.managerRequestId, route.id);
  assert.equal(changeTask(changed, "comment", input), changed);
  assert.equal(changed.revision, task.revision + 1);
});
