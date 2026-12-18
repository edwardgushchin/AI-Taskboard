import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export async function editDocument(prompt, cwd, server, notify) {
  assert.match(prompt, /Loaded board skill humanizer \(.*?Remove empty introductions\./s);
  assert.match(prompt, /Loaded board skill humanizer-ru \(.*?Замените «осуществляет проверку» на «проверяет»/s);
  const plan = JSON.parse(prompt.match(/Assigned work plan: (\{.*\})/)[1]);

  // Apply the fixture procedures from the actual provider payload to the isolated document.
  const [, original, replacement] = prompt.match(/Замените «([^»]+)» на «([^»]+)»/) ?? [];
  const file = join(cwd, "guide.md");
  const input = readFileSync(file, "utf8");
  const edited = input.replace("Важно отметить, что д", "Д").replace(original, replacement);

  const revision = Number(process.env.EDITING_REVISION);
  let sequence = 0;
  async function call(name, args) {
    const id = ++sequence;
    const item = { id: "editing-" + id, type: "mcpToolCall", server: "ai_taskboard", tool: name, arguments: args };
    await notify?.("started", { ...item, status: "inProgress" });
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result } = await response.json();
    await notify?.("completed", { ...item, status: "completed", result });
    return JSON.parse(result.content[0].text);
  }

  const verify = () => call("expert_verify_skills", { revision });
  const command = skill => call("expert_run_skill_command", { revision, command: plan.skillChecks[skill].command });
  const run = async skill => {
    const reply = await command(skill);
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    assert.equal(reply.data.exitCode, 0);
  };
  const failed = await command("humanizer-ru");
  assert.equal(failed.error.code, "SKILL_COMMAND_FAILED");
  writeFileSync(file, edited);
  await run("humanizer");
  const partial = await verify();
  assert.equal(partial.error.code, "SKILL_USE_REQUIRED");
  assert.match(partial.error.message, /humanizer-ru/);
  await run("humanizer-ru");
  const verified = await verify();
  assert.equal(verified.ok, true, JSON.stringify(verified.error));
  writeFileSync(join(cwd, "verified.json"), JSON.stringify(verified));
}
