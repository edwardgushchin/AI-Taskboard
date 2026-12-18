export type UnblockStep = { id: string; independent: boolean };
export type UnblockAttempts = Record<string, number>;

const command = /^(?:(?:пожалуйста,?|please) +)?(?:разблокируй(?:те)?|сними(?:те)? блокировку(?: с)?|unblock) +(?:(?:карточку|карточки|card) +)?(?:#?[tт]-?([0-9]{1,16})|([0-9]{1,16}) +(?:таску|карточку|задачу))(?:,? +(?:пожалуйста|please))?[.!]?$/iu;

export function ownerUnblockSteps(text: string): UnblockStep[] | undefined {
  const steps: UnblockStep[] = [];
  for (const part of text.trim().split(/;|\r?\n/u)) {
    const clause = part.trim();
    const prefix = steps.length ? /^(независимо|independently|затем|then) +/iu.exec(clause) : null;
    const match = command.exec(prefix ? clause.slice(prefix[0].length) : clause);
    if (!match) return;
    const number = Number(match[1] ?? match[2]);
    if (!Number.isSafeInteger(number) || number < 1) return;
    const id = "T-" + String(number).padStart(4, "0");
    if (steps.some(step => step.id === id)) return;
    steps.push({ id, independent: Boolean(prefix && /^(независимо|independently)$/iu.test(prefix[1])) });
  }
  return steps;
}

export function ownerDialogueUnblocks(text: string): string[] {
  const direct = ownerUnblockSteps(text);
  if (direct) return direct.map(step => step.id);

  // A follow-up read can share the request without widening the write scope.
  const clauses = text.trim().split(/(?: +и +| +and +|; *)/iu);
  if (clauses.length !== 2 ||
      !/^(?:покажи(?:те)? (?:её |ее |его )?статус|show (?:its |the )?status)[.!]?$/iu.test(clauses[1].trim())) {
    return [];
  }
  return ownerUnblockSteps(clauses[0])?.map(step => step.id) ?? [];
}

export function readOnlyUnblockTool(name: string, input: unknown) {
  return ["board_list", "task_show", "manager_inbox"].includes(name) ||
    (name === "board_auto_queue" && Boolean(input && typeof input === "object" && !Object.keys(input).length));
}

export function hasUntrackedTurnEffects(items: { type: string; tool?: string; server?: string; arguments?: unknown }[],
  knownWrite: (tool: string, args: unknown) => boolean = tool => tool === "task_unblock") {
  return items.some(item => {
    if (["userMessage", "agentMessage", "reasoning", "plan", "contextCompaction"].includes(item.type)) return false;
    const boardTool = item.type === "dynamicToolCall" || (item.type === "mcpToolCall" && item.server === "ai_taskboard");
    if (!boardTool || !item.tool) return true;
    return !knownWrite(item.tool, item.arguments) && !readOnlyUnblockTool(item.tool, item.arguments);
  });
}

export function dependsOn(start: string, target: string, dependencies: (id: string) => string[] | undefined) {
  const remaining = [start];
  const seen = new Set<string>();
  while (remaining.length) {
    const id = remaining.pop()!;
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const links = dependencies(id);
    // An incomplete graph cannot establish that the operations are independent.
    if (!links) return true;
    remaining.push(...links);
  }
  return false;
}
