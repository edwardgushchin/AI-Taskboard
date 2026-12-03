import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { planNewTask } from "../src/cli/expert-team.ts";
import { locateBoard, onBoard } from "../src/cli/storage.ts";
import { createTask } from "../src/cli/tasks.ts";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";
import { plannedDraft } from "../tests/fixtures/planned-draft.ts";

const owner = "Уточни правила штатных мест и сменных установок.";
const direct = "Уточнил постановку: размеры 2, 5 и 8 относятся к штатным местам. Какой предел мощности выбрать для овердрайва?";
const outcome = "Матрица T-0060 задаёт размеры и рейтинги сменных установок. Выбор предела овердрайва остаётся за владельцем.";
const reading = "Перечитываю описание и критерии карточки.";
const question = "Какая матрица задаёт размеры сменных установок?";
const decision = "Используй подтверждённые пары размера и рейтинга из T-0060.";
const forbidden = /Черновик ждёт разбора агента|Черновик ожидает разбора|Разбор черновика в очереди|The draft is waiting for agent review|Draft discussion is queued/i;

function evidenceSources() {
  const paths = [
    "docs/explanation/architecture.md",
    "scripts/check-draft-discussion.mjs",
    "scripts/draft-dialogue-order-check.mjs",
    "scripts/electron-check.mjs",
    "src/cli/archive.ts",
    "src/cli/task-messages.ts",
    "src/desktop/chat.js",
    "src/desktop/codex-chat.ts",
    "src/desktop/main.ts",
    "src/desktop/renderer.js",
    "src/desktop/locales/ru.json",
  ];
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  return [
    "Git HEAD " + head,
    "SHA-256 от UTF-8 с LF",
    ...paths.map(path => {
      const source = readFileSync(new URL("../" + path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
      return createHash("sha256").update(source).digest("hex") + "  " + path;
    }),
  ];
}

export async function verifyDraftDialogueOrder({
  artifacts, askManager, baseline, capture, check, cli, display, evaluate, evidence, handoffTurns, messages,
  openWrite, project, reopen, report, restart, settings, show, staging, until, viewport, window,
}) {
  assert.equal(process.platform, "win32");
  assert.deepEqual(viewport, [1280, 800]);
  assert.deepEqual(window.getContentSize(), viewport);
  const fixtureDraft = title => onBoard(locateBoard(project), store => {
    const brief = plannedDraft({ title, execution: settings });
    const draft = createTask(store.allocateId(), brief);
    planNewTask(store, draft, brief.expertTeam);
    return store.create(draft);
  });
  const probe = () => evaluate(`(() => {
    const panel = document.querySelector(".task-dialogue:not([hidden])");
    const input = document.querySelector("#task-chat-input");
    const bounds = input?.getBoundingClientRect();
    const beforeInput = [];
    for (let sibling = input?.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (!sibling.hidden && sibling.getClientRects().length && sibling.innerText?.trim()) {
        beforeInput.push(sibling.innerText.trim());
      }
    }
    return {
      viewport: [innerWidth, innerHeight],
      composerVisible: Boolean(bounds?.width && bounds?.height && bounds.top >= 0 && bounds.bottom <= innerHeight),
      beforeInput,
      live: panel?.querySelector(".chat-turn:not([hidden])")?.innerText ?? "",
      dialogue: panel?.innerText ?? "",
      saved: [...panel?.querySelectorAll(".chat-entry") ?? []].map(row => ({
        text: row.innerText,
        at: row.querySelector("time")?.getAttribute("datetime"),
      })),
    };
  })()`);
  const noPrompt = state => {
    assert.deepEqual(state.viewport, viewport);
    assert.equal(state.composerVisible, true);
    assert.doesNotMatch(state.beforeInput.join("\n") + state.dialogue, forbidden);
  };
  const saveCapture = async (label, name) => {
    const state = await probe();
    noPrompt(state);
    await capture(name);
    check(label + ": поле ввода в кадре, над ним " +
      (state.beforeInput.length ? state.beforeInput.join(" / ") : "нет служебного текста") + ".");
  };
  const released = async id => {
    const activity = () => evaluate(`window.taskboard.bootstrap().then(state => ({
      replying: state.replyingTasks?.includes(${JSON.stringify(id)}),
      live: Object.hasOwn(state.discussionActivity ?? {}, ${JSON.stringify(id)}),
    }))`);
    try {
      await until(async () => {
        const { replying, live } = await activity();
        return !replying && !live && !runtimeEntries(project).some(entry => entry.task === id);
      }, "discussion released " + id);
    } catch (error) {
      console.error({
        id,
        phase: show(id).draftDiscussion?.phase,
        providerMode: handoffTurns.get(id)?.mode,
        activity: await activity(),
        runtime: runtimeEntries(project).filter(entry => entry.task === id).map(entry => entry.kind),
      });
      throw error;
    }
  };
  const turnFor = async (id, mode) => {
    try {
      await until(() => handoffTurns.has(id), "provider turn " + id);
    } catch (error) {
      const card = show(id);
      const feedback = await evaluate('document.querySelector(".chat-composer .chat-status:not([hidden])")?.innerText');
      const request = await evaluate(`Promise.race([
        window.dialogueSend, new Promise(resolve => setTimeout(() => resolve("pending"), 250)),
      ])`);
      console.error(JSON.stringify({ id, mode, phase: card.draftDiscussion, feedback, request }));
      throw error;
    }
    const turn = handoffTurns.get(id);
    handoffTurns.delete(id);
    assert.equal(turn.mode, mode);
    return turn;
  };
  const send = (id, text) => evaluate(`void (window.dialogueSend = window.taskboard.chatSend(${JSON.stringify(id)}, ${JSON.stringify({
    ...settings, text, files: [],
  })}))`);
  const answer = (turn, text, at, { waits = false, run } = {}) => {
    // Feed the real audience parser and supply the first event timestamp. The
    // fake provider never renders or saves the authored text by itself.
    const parsedInput = {
      text,
      awaitingAnswer: waits,
      awaitingOwnerAnswer: waits,
      dialogueAudience: "owner",
      awaitingExpertPlan: false,
      ...(turn.mode === undefined ? { confirmsDraft: false } : {}),
    };
    const response = JSON.stringify(parsedInput);
    turn.activity([{
      id: "reply", type: "agentMessage", phase: "final_answer",
      text: response, title: "", status: "completed", at,
    }]);
    turn.finish.resolve({ text: response, run });
  };
  const waiting = (id, failure) => {
    const gate = { id, failure, release: Promise.withResolvers() };
    openWrite(gate);
    return gate;
  };
  const release = gate => {
    openWrite(undefined);
    gate.release.resolve();
  };
  const verifySaved = async id => {
    await until(async () => {
      const state = await probe();
      return state.saved.some(row => row.text.includes(direct)) && state.saved.some(row => row.text.includes(outcome));
    }, "saved owner reply and decision");
    const state = await probe();
    noPrompt(state);
    assert.equal(state.live, "");
    const ownerRow = state.saved.findIndex(row => row.text.includes(owner));
    const directRow = state.saved.findIndex(row => row.text.includes(direct));
    const outcomeRow = state.saved.findIndex(row => row.text.includes(outcome));
    assert.ok(ownerRow >= 0 && ownerRow < directRow && directRow < outcomeRow);
    assert.equal(state.saved.filter(row => row.text.includes(direct)).length, 1);
    assert.equal(state.saved.filter(row => row.text.includes(outcome)).length, 1);
    assert.equal(state.saved[directRow].at, report.directAt);
    assert.equal(state.saved[outcomeRow].at, report.outcomeAt);
    assert.ok(!state.dialogue.includes(reading) && !state.dialogue.includes(question) && !state.dialogue.includes(decision));
    const card = show(id);
    assert.deepEqual(messages(card).map(event => event.text), [owner, direct, outcome]);
    assert.equal(card.awaitingOwnerAnswer, true);
    assert.equal(card.draftConfirmed, false);
    assert.equal(card.status, "draft");
    assert.equal(card.history.some(event => event.action === "approve"), false);
  };
  const writeReport = (name, command) => {
    writeFileSync(join(artifacts, name), [
      "Регрессия T-0499. Сценарий StellarDown/T-0059 воспроизведён на тестовой доске.",
      "Команда: " + command,
      `Профиль: Windows ${process.getSystemVersion()}, Electron ${report.electron}, Chromium ${report.chromium}, встроенный Node ${process.versions.node}.`,
      `Скрытое нативное окно, содержимое и PNG ${viewport.join(" × ")}. Chromium sandbox включён.`,
      "SHA-256 текста исходников после приведения CRLF к LF:",
      ...evidenceSources(),
      ...report.checks.map(line => "PASS " + line),
      "",
    ].join("\n"));
  };
  const checkDecisionDuringInitialReview = async () => {
    const draft = cli(["create"], plannedDraft({ title: "Проверить ответ менеджера во время разбора", execution: settings }));
    const initial = await turnFor(draft.id, "initial");
    // The manager answers a question from another turn. The initial review
    // can otherwise classify its own freshly sent question as a wait.
    const request = cli(["expert-message", draft.id], {
      actor: "agent",
      to: "manager",
      kind: "question",
      text: question,
    });
    cli(["expert-message", draft.id], {
      actor: "manager",
      to: draft.id,
      kind: "decision",
      replyTo: request.sequence,
      text: decision,
    });
    initial.finish.resolve({
      text: JSON.stringify({ questions: "", awaitingOwnerAnswer: false, dialogueAudience: "owner" }),
    });
    const continued = await turnFor(draft.id, "handoff");
    const intermediate = show(draft.id);
    if (baseline) {
      assert.equal(messages(intermediate).length, 1);
      assert.match(messages(intermediate)[0].text, /готова к утверждению/i);
      check("На базе начальный разбор сохранил «Задача готова к утверждению» после ответа менеджера и до обработки его решения.");
    } else {
      assert.equal(messages(intermediate).length, 0);
      assert.equal(intermediate.draftConfirmed, false);
      check("Решение менеджера поступило во время первого разбора. До обработки решения реплика о готовности не сохранялась.");
    }
    const ready = "Сменные установки сверены с T-0060. Черновик готов к утверждению.";
    answer(continued, ready, new Date().toISOString());
    await released(draft.id);
    const confirmed = show(draft.id);
    assert.equal(messages(confirmed).at(-1).text, ready);
    assert.equal(confirmed.status, "draft");
    assert.equal(confirmed.draftConfirmed, true);
    const approved = cli(["approve", draft.id], { revision: confirmed.revision });
    assert.equal(approved.status, "ready");
    assert.equal(approved.history.at(-1).action, "approve");
    check("Подтверждённый черновик перешёл в ready после отдельного штатного утверждения.");
  };
  if (restart) {
    await display(report.dialogueCard);
    await verifySaved(report.dialogueCard);
    await released(report.dialogueCard);
    check("После перезапуска Electron в «Диалоге» один ответ и один итог с прежними ISO-отметками. Карточка остаётся черновиком.");
    writeReport("draft-dialogue-order.txt", "node scripts/check-draft-discussion.mjs --dialogue-order --artifacts .tasks/qa");
    return;
  }

  // Materialize an unconfirmed draft without allowing a queued review to claim it.
  const card = fixtureDraft("Уточнить размеры корабельных установок");
  await display(card.id);
  if (baseline) {
    const state = await probe();
    assert.match(state.beforeInput.join("\n"), forbidden);
    check("На базе черновик без активного ответа показывает общую надпись над полем ввода.");
  } else {
    await saveCapture("При открытии без активного ответа", "draft-dialogue-idle.png");
  }
  await send(card.id, owner);
  const ordinary = await turnFor(card.id, undefined);
  const original = show(card.id);
  const ownerAt = Date.parse(messages(original)[0].at);
  report.directAt = new Date(ownerAt + 60_000).toISOString();
  report.outcomeAt = new Date(ownerAt + 120_000).toISOString();
  const revision = original.revision;
  cli(["update", card.id], { revision, description: "Различать размеры штатных мест и сменных установок." });
  assert.ok(show(card.id).revision > revision);
  const request = await askManager(ordinary.mcp, { to: "manager", kind: "question", text: question });
  const managerReply = cli(["expert-message", card.id], {
    actor: "manager", to: card.id, kind: "decision", replyTo: request, text: decision,
  });
  const write = waiting(card.id);
  answer(ordinary, direct, report.directAt, {
    waits: true,
    run: [{
      id: "reading",
      type: "agentMessage",
      phase: "commentary",
      status: "completed",
      title: "",
      text: reading,
      at: report.directAt,
    }],
  });
  try {
    await until(() => write.waiting, "ordinary reply at the save boundary");
    if (baseline) {
      assert.ok(!(await probe()).dialogue.includes(direct));
      check("На базе обычный ответ с определённым адресатом не переходит в живую ленту перед записью.");
    } else {
      await until(async () => (await probe()).live.includes(direct), "live direct reply before save");
      assert.ok(!(await probe()).dialogue.includes(reading));
      assert.equal(messages(show(card.id)).length, 1);
      await saveCapture("Перед сохранением обычного ответа", "draft-dialogue-answer.png");
    }
  } finally {
    release(write);
  }
  const continued = await turnFor(card.id, "handoff");
  assert.ok(continued.context.managerReplies.some(reply => reply.sequence === managerReply.sequence && reply.replyTo === request));
  if (baseline) {
    assert.deepEqual(messages(show(card.id)).map(event => event.text), [owner]);
    check("На базе обычная реплика отсутствует в истории после перехода от изменённой ревизии к продолжению.");
    answer(continued, outcome, report.outcomeAt);
    await released(card.id);
    await checkDecisionDuringInitialReview();
    writeReport("draft-dialogue-baseline.txt",
      "node scripts/check-draft-discussion.mjs --dialogue-order --expect-dialogue-order-gap --artifacts <каталог>");
    return;
  }
  assert.deepEqual(messages(show(card.id)).map(event => event.text), [owner, direct]);
  answer(continued, outcome, report.outcomeAt);
  await released(card.id);
  await verifySaved(card.id);
  const saved = show(card.id);
  cli(["approve", card.id], { revision: saved.revision }, project, "TASK_AWAITING_ANSWER");
  check("Связанный ответ менеджера породил видимый итог, переписка с менеджером скрыта, отдельный вопрос владельцу блокирует утверждение.");
  await evaluate(`document.querySelector('[aria-controls="task-chat-work"]').click()`);
  await until(() => evaluate(`document.querySelector("#task-chat-work:not([hidden])")?.innerText.includes(${JSON.stringify(reading)})`), "technical text in work activity");
  await evaluate(`document.querySelector('[aria-controls="task-chat-dialogue"]').click()`);
  check("Техническая реплика о перечитывании доступна в «Ходе работы».");
  await reopen(card.id);
  await verifySaved(card.id);
  await saveCapture("После закрытия и повторного открытия", "draft-dialogue-reopened.png");
  await checkDecisionDuringInitialReview();

  const failureText = "Тестовый отказ записи ответа.";
  const failureAnswer = "Этот ответ ещё не сохранён.";
  const failedCard = fixtureDraft("Проверить отказ сохранения");
  await display(failedCard.id);
  cli(["chat", failedCard.id], { ...settings, text: "Проверь обработку отказа записи." });
  await display(failedCard.id);
  await until(() => evaluate('Boolean(document.querySelector(".chat-retry-reply:not([hidden]):enabled"))'), "retry action ready");
  await evaluate('document.querySelector(".chat-retry-reply").click()');
  const failing = await turnFor(failedCard.id, undefined);
  const failingWrite = waiting(failedCard.id, failureText);
  answer(failing, failureAnswer, new Date().toISOString());
  try {
    await until(async () => failingWrite.waiting && (await probe()).live.includes(failureAnswer), "failed reply visible before write");
  } finally {
    release(failingWrite);
  }
  await released(failedCard.id);
  await until(() => evaluate(`document.querySelector(".chat-composer .chat-status:not([hidden])")?.textContent.includes(${JSON.stringify(failureText)}) &&
    Boolean(document.querySelector(".chat-retry-reply:not([hidden]):enabled"))`), "write error and retry visible");
  assert.ok(!messages(show(failedCard.id)).some(event => event.text === failureAnswer));
  check("Отказ записи завершил живой ответ, показал причину и доступное действие «Повторить ответ».");
  report.dialogueCard = card.id;
  assert.ok(!readdirSync(staging).some(name => name.startsWith("ai-taskboard-chat-")));
  check("После закрытия и повторного открытия панели завершённый диалог не удерживает writer, слот или живую ленту.");
  writeFileSync(evidence, JSON.stringify(report));
}
