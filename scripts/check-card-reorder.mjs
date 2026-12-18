import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function checkCardReorder({ window, evaluate, check, capture, artifacts, root, checks }) {
  const report = [];
  const verify = async (code, label) => {
    await check(code, label);
    report.push("PASS: " + label);
  };
  const sample = async (label, image) => {
    const state = await evaluate("sampleReorder()");
    report.push(label + ": " + JSON.stringify(state));
    if (image) await capture(image);
  };
  window.webContents.debugger.attach();
  const motion = value => window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
    features: value ? [{ name: "prefers-reduced-motion", value }] : [],
  });
  await motion("no-preference");
  await evaluate(`
    const date = day => "2026-11-" + String(day).padStart(2, "0") + "T12:00:00.000Z";
    const ids = ["T-1101", "T-1102", "T-1103", "T-1104"];
    const titles = ["Первая карточка", "Вторая карточка", "Обновляемая карточка", "Четвёртая карточка"];
    const reorderTasks = ids.map((id, index) => task(id, titles[index], { updatedAt: date(4 - index) }));
    const overflowTasks = Array.from({ length: 18 }, (_, index) => task("T-" + (1201 + index), "Карточка в черновиках", {
      status: "draft",
      description: "Эта колонка задаёт вертикальную прокрутку доски.",
    }));
    const activityTasks = [
      task("T-1301", "Работа по плану", { status: "in_progress", updatedAt: date(4) }),
      task("T-1302", "Активный исполнитель", { status: "in_progress", updatedAt: date(3) }),
      task("T-1303", "Готовая проверка", { status: "review", updatedAt: date(4) }),
      task("T-1304", "Активная проверка", { status: "review", updatedAt: date(3) }),
    ];
    fixture.project = "card-reorder-fixture";
    fixture.board.tasks = [...reorderTasks, ...overflowTasks, ...activityTasks];
    push();
    settle();
  `);
  await evaluate(`
    const scrollBoard = byId("lanes");
    const reorderCards = ids.map(findCard);
    const watched = reorderCards.slice(0, 3);
    const changed = reorderCards[2];
    const scrollPosition = 24;
    const order = state => Array.from(lane(state).querySelectorAll(".task-card .task-id"), node => node.textContent);
    const sampleReorder = () => ({
      order: order("ready"),
      scroll: scrollBoard.scrollTop,
      focus: document.activeElement?.querySelector(".task-id")?.textContent,
      points: reorderCards.map(node => {
        const rect = node.getBoundingClientRect();
        return [rect.left, rect.top].map(value => Number(value.toFixed(2)));
      }),
    });
    const hasOrder = (state, expected) => order(state).join(",") === expected.join(",");
    const movesFor = cards => cards.map(node => node.getAnimations().find(animation => animation.id === "task-card-move"));
    const seek = (animations, time) => {
      for (const animation of animations.filter(Boolean)) {
        animation.pause();
        animation.currentTime = time;
      }
    };
    const finish = animations => {
      for (const animation of animations.filter(Boolean)) animation.finish();
    };
    const samePoints = (a, b) => a.points.every((point, index) => point.every((value, axis) =>
      Math.abs(value - b.points[index][axis]) < 1));
    const updateTime = (index, day) => {
      reorderTasks[index].updatedAt = date(day);
      push();
    };
    lane("draft").querySelector(".lane-more")?.click();
    settle().then(() => {
      changed.focus({ preventScroll: true });
      scrollBoard.scrollTop = scrollPosition;
      return settle();
    });
  `);
  const initial = await evaluate(`({ viewport: [innerWidth, innerHeight], ...sampleReorder(),
    scrollRange: scrollBoard.scrollHeight - scrollBoard.clientHeight })`);
  await verify(`innerWidth === 1440 && innerHeight === 900 && scrollBoard.scrollTop === scrollPosition &&
    document.activeElement === changed && hasOrder("ready", ids)`,
  "1440×900 board starts scrolled with the middle card focused: " + JSON.stringify(initial));
  await evaluate(`const beforeReorder = sampleReorder(); void 0;`);
  await sample("Before timestamp change", "reorder-start.png");
  await verify(`(() => {
    updateTime(2, 5);
    const animations = movesFor(watched);
    seek(animations, 0);
    return animations.every(Boolean) && !movesFor([reorderCards[3]])[0] &&
      hasOrder("ready", [ids[2], ids[0], ids[1], ids[3]]) && samePoints(beforeReorder, sampleReorder());
  })()`, "new timestamp starts three moves at their previous visual positions and leaves the fourth card still");
  await evaluate(`
    const firstReorder = movesFor(watched);
    seek(firstReorder, 145);
    const midwayReorder = sampleReorder();
    void 0;
  `);
  await verify(`(() => {
    push();
    return movesFor(watched).every((animation, index) => animation === firstReorder[index]) &&
      samePoints(midwayReorder, sampleReorder());
  })()`, "unchanged snapshot keeps the running animations and their visible positions");
  await sample("Timestamp animation at 145 ms", "reorder-midway.png");
  await evaluate(`finish(firstReorder); settle()`);
  await verify(`(() => {
    const after = sampleReorder();
    return !movesFor(reorderCards).some(Boolean) && after.scroll === scrollPosition && after.focus === ids[2] &&
      watched.every((node, index) => {
        const start = beforeReorder.points[index][1];
        const mid = midwayReorder.points[index][1];
        const end = after.points[index][1];
        return mid > Math.min(start, end) && mid < Math.max(start, end);
      }) && after.points[2][1] < after.points[0][1] && after.points[0][1] < after.points[1][1];
  })()`, "all three intermediate positions lie between the start and the sorted final layout");
  await sample("Timestamp animation finished", "reorder-finish.png");
  await verify(`(() => {
    const settled = sampleReorder();
    updateTime(2, 6);
    return !movesFor(reorderCards).some(Boolean) && samePoints(settled, sampleReorder());
  })()`, "timestamp change that preserves order starts no motion");
  await verify(`(() => {
    updateTime(1, 7);
    const previous = movesFor(watched);
    seek(previous, 90);
    const before = sampleReorder();
    updateTime(0, 8);
    const continued = movesFor(watched);
    seek(continued, 0);
    return previous.every(Boolean) && continued.every(Boolean) &&
      previous.every(animation => animation.playState === "idle") && samePoints(before, sampleReorder());
  })()`, "a second reorder replaces three in-flight animations from their current rendered positions");
  await sample("Retargeted animation at 0 ms");
  await evaluate(`finish(movesFor(watched)); settle()`);
  await verify(`hasOrder("ready", [ids[0], ids[1], ids[2], ids[3]]) &&
    scrollBoard.scrollTop === scrollPosition && document.activeElement === changed`,
  "retargeting settles at the newest order with focus and scroll preserved");
  await motion("reduce");
  await evaluate(`settle()`);
  await verify(`(() => {
    updateTime(2, 9);
    return matchMedia("(prefers-reduced-motion: reduce)").matches && !movesFor(reorderCards).some(Boolean) &&
      hasOrder("ready", [ids[2], ids[0], ids[1], ids[3]]) && scrollBoard.scrollTop === scrollPosition &&
      document.activeElement === changed;
  })()`, "reduced motion applies the same timestamp order immediately and preserves focus and scroll");
  await motion("no-preference");
  await evaluate(`settle()`);
  for (const [state, ids, activity] of [
    ["in_progress", ["T-1301", "T-1302"], `fixture.runningTasks = ["T-1302"];`],
    ["review", ["T-1303", "T-1304"], `fixture.reviewingTasks = { "T-1304": true };`],
  ]) {
    await verify(`(() => {
      const ids = ${JSON.stringify(ids)};
      const cards = ids.map(findCard);
      const start = cards.map(card => card.getBoundingClientRect());
      ${activity}
      push();
      const animations = movesFor(cards);
      seek(animations, 0);
      const moved = animations.every(Boolean) && cards.every((card, index) =>
        Math.abs(card.getBoundingClientRect().top - start[index].top) < 1);
      finish(animations);
      return moved && hasOrder(${JSON.stringify(state)}, ids.toReversed());
    })()`, `${state} activity update animates a reorder without an updatedAt change`);
  }
  for (const scheduled of [true, false]) {
    await verify(`(() => {
      const before = sampleReorder();
      if (${scheduled}) {
        reorderTasks[3].schedule = { everyMinutes: 60, nextAt: date(10), paused: true };
      } else {
        delete reorderTasks[3].schedule;
      }
      push();
      const animations = movesFor(reorderCards);
      seek(animations, 0);
      const preservesPositions = samePoints(before, sampleReorder());
      finish(animations);
      const expected = ${scheduled} ? [ids[3], ids[2], ids[0], ids[1]] : [ids[2], ids[0], ids[1], ids[3]];
      return animations.every(Boolean) && preservesPositions && hasOrder("ready", expected);
    })()`, `${scheduled ? "Adding a paused schedule" : "Removing the schedule"} animates the reorder without a timestamp change`);
  }
  window.webContents.debugger.detach();

  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const sources = [
    "scripts/check-board.mjs", "scripts/check-card-reorder.mjs", "scripts/electron-check.mjs", "package-lock.json",
    ...["renderer.js", "index.html", "styles.css", "themes.css", "image-preview.js", "review-diff.js",
      "source-files.cjs", "markdown.js", "chat.js", "localization.cjs", "vendor/codicons/codicon.css",
      "vendor/codicons/codicon.ttf"].map(name => "src/desktop/" + name),
  ];
  writeFileSync(join(artifacts, "reorder-report.txt"), [
    `${process.platform}/${process.arch}; Electron ${process.versions.electron}; Chromium ${process.versions.chrome}; Node ${process.versions.node}`,
    "Command: node scripts/check-board.mjs --card-movement-only --artifacts .tasks/qa/T-0417",
    `Window content size: ${window.getContentSize().join("×")}; CSS viewport: 1440×900. Chromium sandbox enabled.`,
    `Git base: ${git("rev-parse", "HEAD")}; tested worktree source Git blobs after clean filters:`,
    ...sources.map(path => `${git("hash-object", "--path=" + path, path)}  ${path}`),
    "",
    `Existing movement fixture and boot: ${checks} checks passed (including intercolumn movement and entrance).`,
    ...report,
    "",
  ].join("\n"));
}
