<!-- ai-taskboard:project-rules:start -->
<!-- ai-taskboard:rules-version:c95354527075fee756895609d705ef454f142e5d84769f92a55a3f7ac78389d0 -->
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
