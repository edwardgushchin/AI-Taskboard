<!-- ai-taskboard:workflow:start -->
## AI Taskboard workflow

Use the board tools supplied for your role. Read the current card, its criteria and messages before acting. When using the CLI supplied by the board, pass `--project` with the board root. Use the board tools or CLI for card updates and keep work in the working directory assigned to the card.

- **Manager:** use the board tools to draft, approve and start cards. Apply the current review mode and respect human decisions and required independent review before acceptance.
- **Executor:** verify the criteria in the assigned copy. Record checkpoints with `progress` and concrete blockers with `block` (or the equivalent `task_record_result` actions). Submit from a reviewed `preview` using its token and report checks and limitations. For recurring work, record the scheduled result with `progress`.
- **Reviewer:** inspect the submission and evidence against the card. Report approval or actionable findings through the review result. Acceptance follows the board's current review mode.
<!-- ai-taskboard:rules-version:c904c3ad5ae5e744225503bf2f78264838877f7679aa22833046a808c53c79af -->
<!-- ai-taskboard:workflow:end -->

<!-- ai-taskboard:project-rules:start -->
## Project rules

# Repository Guidelines

## Design Decisions

- Read [docs/explanation/architecture.md](docs/explanation/architecture.md) before changing product behavior. When a change revises a documented decision, update the relevant section there.
- Use glyphs from the bundled Codicons font for all desktop UI icons. Do not add SVG icons or draw icons in CSS. If a native control only accepts an image, render the corresponding font glyph into an image.

## Verification

- Run the repository checks relevant to the change. For behavior changes, verify the affected workflow and any failure case the change can introduce.
- Report the checks you ran, their results, and any gaps that affect verification.
- A confirmed memory leak in a submitted change blocks acceptance. A confirmed leak in a release candidate blocks publication. Fix the retention and repeat the affected check before proceeding.
- When a change touches the lifetime of a window, chat, subscription, timer, cache or process, repeat its create/use/release cycle and verify resource disposal. Follow the [memory regression procedure](docs/how-to/development.md#проверить-освобождение-памяти).

## Zero tolerance for leftover temporary files

- Reserve `.dev-diary` for Codex Worklog entries. Put disposable files, test profiles, and fixtures in a dedicated system temporary directory for each run.
- Set up automatic cleanup when creating temporary resources. Remove the temporary files and directories you created, stop their helper processes, and verify cleanup before reporting completion. Do this without waiting for a user reminder.
- If a check fails, keep the diagnostic evidence needed to understand or reproduce the failure and record where it is. Clean up the rest. Preserve requested deliverables and pre-existing user files.

## Commits and Pull Requests

- Use Conventional Commits, for example `docs: clarify contribution rules`.
- In pull requests, summarize the change, link the relevant issue or task when available, and include screenshots for visible UI changes.

Устраняй причину проблемы, а не ее следствие

Делай одну вещь за раз, не все понемногу

Должен быть более быстрый способ итерировать, чем сейчас

Если находишь баг или ошибку, создай карточку на ее исправление автоматически

Доска должна быть мега производительной и отзывчивой

Нужно оптимизировать использование памяти по максимуму

Запускай автоматические проверки в скрытом или headless-режиме. Тесты не должны показывать окна, захватывать фокус или мешать обычной работе пользователя. Для сценариев, которым нужна видимость окна, используй изолированную сессию. Обычное рабочее окно AI Taskboard можно открывать и перезапускать.

Для каждой задачи подбирай профиль исполнителя и применимые навыки эксперта. До запуска назначай проверяемое действие для каждого выбранного навыка. При сдаче и ревью сверяй подтверждение успешного выполнения в нужной попытке. Если дополнительный навык неприменим, зафиксируй причину выбора в плане.

Обычный git push разрешён без отдельного подтверждения.

Правило выпуска AI Taskboard. Исправления существующего поведения, регрессий, производительности и проверок относятся к 0.2.0-alpha. Новые возможности относятся к 0.2.1-alpha. Назначай milestone при создании карточки. До приёмки T-0657 добавляй каждое новое исправление 0.2.0-alpha в её зависимости, а каждой новой функции 0.2.1-alpha добавляй зависимость от T-0657. Не запускай и не возобновляй разработку функций, пока T-0657 не принята. Перед приёмкой T-0657 повторно сверяй все открытые исправления выпуска, включая черновики и заблокированные карточки.
<!-- ai-taskboard:project-rules:end -->
