import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runtimeEntries } from "../src/desktop/board-runtime.ts";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const composer = '#board-draft textarea[name="request"]';
const errorRow = ".board-queued-attachment-error";
const preview = ".board-queued-thumbnail img";
const quote = JSON.stringify;

async function chooseFile(window, picker, path) {
  const debuggerApi = window.webContents.debugger;
  debuggerApi.attach();
  try {
    const { root } = await debuggerApi.sendCommand("DOM.getDocument");
    const { nodeId } = await debuggerApi.sendCommand("DOM.querySelector", { nodeId: root.nodeId, selector: picker });
    assert.ok(nodeId, picker);
    await debuggerApi.sendCommand("DOM.setFileInputFiles", { nodeId, files: [path] });
  } finally {
    debuggerApi.detach();
  }
}

export async function verifyQueuedAttachments({
  wide, second, board, scratch, artifacts, root, picture, report, requests, heldRequests,
  evaluate: execute, eventually, ready, queue, submit, pass, dialogueWriter, fixture,
}) {
  const evaluate = async (window, script) => {
    try {
      return await execute(window, script);
    } catch (error) {
      throw new Error("Ошибка сценария окна " + window.id + ": " + script.trim().slice(0, 240), { cause: error });
    }
  };
  const bytes = Buffer.from(picture, "base64");
  const source = "data:image/png;base64," + picture;
  const { nativeImage } = await import("electron");
  const replacementBytes = nativeImage.createFromBuffer(bytes).resize({ width: 10 }).toPNG();
  assert.ok(replacementBytes.length);
  assert.notEqual(sha256(replacementBytes), sha256(bytes));
  const replacementPicture = replacementBytes.toString("base64");
  const replacementSource = "data:image/png;base64," + replacementPicture;
  const queueDir = join(board, ".tasks", "manager-queue");
  const temporaryReceipts = join(scratch, "profile", "attachment-scratch");
  const disk = id => join(queueDir, id + ".json");
  const read = id => JSON.parse(readFileSync(disk(id), "utf8"));
  const find = (window, id) => eventually(async () => (await queue(window)).find(job => job.id === id),
    "запись " + id);
  const requestIds = () => requests.map(request => request.id);
  const drained = () => eventually(async () => !dialogueWriter() && !(await queue(wide)).length,
    "отправка очереди и освобождение блокировки");
  const queueIpc = (window, expression) => evaluate(window, `window.taskboard.boardQueue(${quote(board)}, ${expression})`);
  const notify = () => fixture.repeat(board, "orchestrator-queue", {});
  const logRequests = (label, start) => {
    const delivered = requests.slice(start).map(({ id, prompt, images }) => ({
      id,
      text: prompt,
      images: images.map(image => {
        const binary = Buffer.from(image.split(",")[1], "base64");
        return { bytes: binary.length, sha256: sha256(binary) };
      }),
    }));
    report.push(label + ": " + JSON.stringify(delivered));
  };
  const open = async window => {
    await evaluate(window, `document.querySelector(${quote(composer)}).click()`);
    await eventually(() => evaluate(window, 'document.querySelector("#board-draft").hasAttribute("data-open")'),
      "открытие диалога в окне " + window.id);
  };
  const button = (window, selector, label) => evaluate(window, `
    (() => {
      const button = [...document.querySelectorAll(${quote(selector)})]
        .find(button => !button.disabled && button.textContent.trim() === ${quote(label)});
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  const capture = async name => {
    await evaluate(wide, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const image = await wide.webContents.capturePage();
    assert.deepEqual(image.getSize(), { width: 1440, height: 900 });
    const png = image.toPNG();
    assert.ok(png.length < 4 * 1024 * 1024);
    writeFileSync(join(artifacts, name), png);
    report.push(name + " (1440×900), SHA-256 " + sha256(png));
  };
  const awaitPreview = window => eventually(() => evaluate(window,
    `document.querySelector(${quote(preview)})?.naturalWidth === 20`), "отрисовка миниатюры");
  const withHold = async (title, test) => {
    const hold = Promise.withResolvers();
    heldRequests.set(title, hold);
    try {
      await submit(wide, title);
      await eventually(() => requests.at(-1)?.prompt === title, "загрузка активного хода: " + title);
      for (const window of [wide, second]) {
        fixture.refreshFrame(window);
        await eventually(() => evaluate(window, "frame.managerBusy"), "состояние занятого диалога");
      }
      await test(hold);
    } finally {
      hold.resolve();
      heldRequests.delete(title);
    }
  };
  const seed = async (draft, files) => {
    const id = randomUUID();
    const result = await queueIpc(wide, `"add", ${quote(id)}, ${quote(draft)}, false,
      ${quote(files)}.map(({ name, bytes }) => ({
        name, type: "image/png", bytes: Uint8Array.from(atob(bytes), character => character.charCodeAt(0)).buffer,
      }))`);
    assert.equal(result.ok, true, JSON.stringify(result));
    notify();
    return id;
  };
  const healthy = { name: "working.png", bytes: picture };
  const localPath = join(scratch, "linked-image.png");
  writeFileSync(localPath, bytes);
  await open(wide);
  await open(second);

  await withHold("Активный запрос перед проверкой изображений", async hold => {
    const start = requests.length;
    await submit(wide, "", picture);
    const image = await eventually(async () => (await queue(second)).find(job => job.draft === "" && job.files.length),
      "вставленный PNG в записи без текста");
    const stored = read(image.id);
    assert.equal(stored.draft, "");
    assert.equal(stored.files[0].bytes, picture);
    assert.equal(sha256(Buffer.from(image.files[0].bytes)), sha256(bytes));
    await awaitPreview(wide);
    await awaitPreview(second);
    await capture("queued-image.png");
    await evaluate(wide, 'document.querySelector(".board-queued-thumbnail").click()');
    await eventually(() => evaluate(wide, 'document.querySelector(".image-preview[open] img:not([hidden])")?.naturalWidth === 20'),
      "открытие PNG в просмотрщике");
    await evaluate(wide, 'document.querySelector(".image-preview[open]").close()');

    const loaded = once(second.webContents, "did-finish-load");
    second.webContents.reload();
    await loaded;
    await ready(second);
    await open(second);
    assert.equal(fixture.observerCount(board), 2);
    await awaitPreview(second);
    assert.equal(sha256(Buffer.from((await find(second, image.id)).files[0].bytes)), sha256(bytes));

    const editedText = "Отредактированное сообщение со снимком";
    await submit(second, "Сообщение со снимком перед правкой", picture);
    const editable = await eventually(async () => (await queue(wide)).find(job => job.draft.includes("перед правкой")),
      "сохранение редактируемого сообщения");
    await eventually(() => evaluate(second, `
      (async () => {
        const row = [...document.querySelectorAll(".board-queued-row")].find(row => row.innerText.includes("перед правкой"));
        const edit = [...(row?.querySelectorAll("button") ?? [])].find(button => button.textContent.trim() === "Изменить");
        if (!edit) return false;
        edit.click();
        await Promise.resolve();
        const input = row.querySelector(".board-queued-edit");
        input.value = ${quote(editedText)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
        [...row.querySelectorAll("button")].find(button => button.textContent.trim() === "Сохранить").click();
        return true;
      })()
    `), "редактирование строки очереди во втором окне");
    await eventually(() => read(editable.id).draft === editedText, "записанная правка текста");
    assert.equal(read(editable.id).files[0].bytes, picture);

    await chooseFile(wide, '#board-draft input[type="file"][multiple]', localPath);
    await submit(wide, "Сообщение с локальной ссылкой");
    const linked = await eventually(async () => (await queue(second)).find(job => job.draft.endsWith("локальной ссылкой")),
      "сохранение локальной ссылки");
    assert.equal(linked.files[0].link?.path.toLowerCase(), localPath.toLowerCase());
    assert.equal(read(linked.id).files[0].bytes, "");

    hold.resolve();
    await drained();
    assert.deepEqual(requestIds().slice(start), [image.id, editable.id, linked.id]);
    const [blank, edited, local] = requests.slice(start);
    assert.deepEqual(blank.images, [source]);
    assert.deepEqual(edited.images, [source]);
    assert.match(edited.prompt, /Отредактированное сообщение со снимком/);
    assert.deepEqual(local.images, []);
    assert.match(local.prompt, /Сообщение с локальной ссылкой/);
    for (let count = 0; count < 3; count++) notify();
    await delay(300);
    assert.deepEqual(requestIds().slice(start), [image.id, editable.id, linked.id]);
    pass(`PNG без текста: источник, JSON очереди, чтение IPC и запрос совпали, ${bytes.length} байт, SHA-256 ${sha256(bytes)}.`);
    pass("Миниатюра открылась, байты сохранились после открытия нового окна и редактирования текста, повторная доставка событий не дала дублей. Локальный файл остался ссылкой без копии байтов.");
    logRequests("Запросы примеров со снимком и локальной ссылкой", start);
  });

  for (const { label, draft, rest, replace, local, invalidBytes, expectedImages } of [
    { label: "замена", draft: "Сохранить текст и исправное вложение", rest: [healthy], replace: true, invalidBytes: "QUJD",
      expectedImages: [replacementSource, source] },
    { label: "удаление с текстом", draft: "Оставить текст без вложений", rest: [], expectedImages: [] },
    { label: "удаление с исправным PNG без текста", draft: "", rest: [healthy], expectedImages: [source] },
    { label: "удаление повреждённых данных", draft: "Оставить текст после повреждения", rest: [],
      invalidBytes: "a!b=", expectedImages: [] },
    { label: "удаление пустой записи", draft: "", rest: [], expectedImages: null },
    { label: "удаление недоступной локальной ссылки", draft: "После удаления локальной ссылки",
      rest: [], local: true, expectedImages: [] },
  ]) {
    await withHold("Активный запрос: " + label, async hold => {
      const start = requests.length;
      const after = "Следующее сообщение: " + label;
      let brokenId;
      if (local) {
        await chooseFile(wide, '#board-draft input[type="file"][multiple]', localPath);
        await submit(wide, draft);
        brokenId = (await eventually(async () => (await queue(wide)).find(job => job.draft === draft),
          "ссылка для проверки исчезнувшего файла")).id;
        unlinkSync(localPath);
      } else {
        brokenId = await seed(draft, [{ ...healthy, name: "image.png" }, ...rest]);
        const saved = read(brokenId);
        saved.files[0].bytes = invalidBytes ?? "";
        const temporary = disk(brokenId) + ".tmp";
        writeFileSync(temporary, JSON.stringify(saved));
        renameSync(temporary, disk(brokenId));
      }
      const followingId = await seed(after, []);
      const saved = readFileSync(disk(brokenId), "utf8");
      notify();
      const failure = await eventually(() => evaluate(wide, `
        (() => {
          const row = document.querySelector(${quote(errorRow)});
          if (!row || row.hidden) return false;
          const actions = [...row.querySelectorAll("button")].filter(button => !button.disabled)
            .map(button => button.textContent.trim());
          return actions.join("/") === "Заменить вложение/Удалить вложение" && row.querySelector("span").innerText;
        })()
      `), "причина и оба действия для " + label);
      const reason = local ? /linked-image\.png.*Attachment unavailable/ :
        invalidBytes ? /image\.png.*Сохранённые данные вложения повреждены/ : /image\.png.*Вложение пустое/;
      assert.match(failure, reason);
      if (replace) await capture("queued-image-unavailable.png");

      hold.resolve();
      await eventually(() => !dialogueWriter(), "освобождение диалога перед проверкой паузы");
      const blocked = await evaluate(wide,
        `window.taskboard.boardRequest(${quote(draft)}, [], ${quote(board)}, false, false, ${quote(brokenId)})`);
      assert.equal(blocked.error?.code, "BOARD_ATTACHMENT_UNAVAILABLE", JSON.stringify(blocked));
      if (replace) {
        const rejected = await queueIpc(wide, `"repair-attachment", ${quote(brokenId)}, "0x0", null, []`);
        assert.equal(rejected.error?.code, "INVALID_INPUT", JSON.stringify(rejected));
        report.push("Индекс исправления строкой 0x0 отклонён с INVALID_INPUT. Рабочее исправление ниже выполнено из интерфейса.");
      }
      for (let count = 0; count < 3; count++) notify();
      await delay(350);
      for (const window of [wide, second]) {
        assert.deepEqual((await queue(window)).map(job => job.id), [brokenId, followingId]);
      }
      assert.equal(readFileSync(disk(brokenId), "utf8"), saved);
      assert.deepEqual(requestIds().slice(start), []);
      report.push(label + " до решения: порядок " + JSON.stringify([brokenId, followingId]) +
        ", прямой IPC вернул BOARD_ATTACHMENT_UNAVAILABLE, JSON первой записи совпал побайтово, запросов 0, причина " + failure);

      if (replace) {
        await evaluate(wide, `
          document.querySelector(${quote(errorRow + ' input[type="file"]')})
            .addEventListener("click", event => event.preventDefault(), { once: true });
        `);
        assert.equal(await button(wide, errorRow + " button", "Заменить вложение"), true);
        await evaluate(wide, `(() => {
          const input = document.querySelector(${quote(errorRow + ' input[type="file"]')});
          const transfer = new DataTransfer();
          const bytes = Uint8Array.from(atob(${quote(replacementPicture)}), character => character.charCodeAt(0));
          transfer.items.add(new File([bytes], "replacement.png", { type: "image/png" }));
          input.files = transfer.files;
          input.dispatchEvent(new Event("change", { bubbles: true }));
        })()`);
      } else {
        assert.equal(await button(wide, errorRow + " button", "Удалить вложение"), true);
      }
      await drained();
      assert.deepEqual(requestIds().slice(start), expectedImages ? [brokenId, followingId] : [followingId]);
      assert.equal(existsSync(disk(brokenId)), false);
      if (expectedImages) {
        const sent = requests[start];
        assert.deepEqual(sent.images, expectedImages);
        if (draft) assert.ok(sent.prompt.includes(draft));
      }
      logRequests(label + " после решения", start);
      pass(label + " — наблюдаемый порядок отправки и сохранённое содержимое совпали.");
    });
  }

  for (let cycle = 0; cycle < 2; cycle++) {
    const contents = second.webContents;
    second.close();
    await eventually(() => second.isDestroyed() && contents.isDestroyed() && fixture.observerCount(board) === 1,
      "освобождение окна, webContents и подписки, цикл " + (cycle + 1), 25_000);
    if (cycle === 0) {
      second = fixture.openWindow(board);
      await ready(second);
      assert.equal(fixture.observerCount(board), 2);
    }
  }
  assert.equal(runtimeEntries(board).filter(entry => entry.task?.startsWith("manager:")).length, 0);
  await eventually(() => !existsSync(temporaryReceipts) || !readdirSync(temporaryReceipts).length,
    "освобождение временных файлов вложений");
  pass("Оба закрытых окна освобождали свой webContents и подписку. В конце осталась подписка первого окна, записей хода и временных квитанций вложений нет.");
  const help = readFileSync(join(root, "docs/reference/agents.md"), "utf8");
  const recoveryHelp = help.split("\n").find(line => line.includes("Если вложение в очереди"));
  assert.ok(recoveryHelp?.includes("Заменить вложение") && recoveryHelp.includes("Удалить вложение") &&
    recoveryHelp.includes("место в очереди") && recoveryHelp.includes("без запроса к провайдеру"));
  pass("Сверена справка docs/reference/agents.md, раздел «Отправка сообщений менеджеру». Описаны сохранение места и остального содержимого, оба действия и удаление опустевшей записи.");
  report.push("Профиль: скрытые локальные окна Windows Electron, изолированная доска и тестовый провайдер. " +
    "PNG подан через ClipboardEvent/DataTransfer с реальной DOM-обработкой приложения. Системный буфер обмена не использовался в этом прогоне. Linux и macOS не запускались.");
}
