<!-- ai-taskboard:project-rules:start -->
<!-- ai-taskboard:rules-version:6d050d0e348e082dc79a179b4168b16c01049b4885bcf21cb4bd1287500227bb -->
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

Правило выпуска AI Taskboard. Версия 0.2.0-alpha опубликована. Не привязывай карточки к вехам уже выпущенных версий. При создании карточки назначай ближайшую невыпущенную веху. Сейчас для исправлений, регрессий, проверок, оптимизаций и новых возможностей это 0.2.1-alpha.

Перед сдачей изменений кода, зависимостей или конфигурации сборки выполни npm run check и headless-тесты затронутых компонентов. При изменении общего кода проверь всех затронутых потребителей. Укажи команды, ревизию и результаты. Ревьюер проверяет полноту покрытия и результаты. Ошибка типов, упавший или пропущенный обязательный тест препятствуют приёмке. deslop-please даёт рекомендации. Сравни замечания линтера с базой при одинаковых правилах и версиях инструмента. Подтверждённые прежние замечания без ухудшения покажи отдельно как технический долг. Они сами по себе не требуют переделки или отказа в приёмке. Новое замечание обязательного линтера устрани либо обоснуй точечное исключение. Для временной заготовки укажи причину, область, связь с задачей или архитектурным решением и условие снятия. Ревьюер явно принимает или отклоняет каждое исключение. При подключении модуля перепроверь и сними устаревшие исключения. Не обходи обязательные проверки доски и не добавляй фиктивные вызовы.

Обеспечивай полный паритет графического интерфейса и CLI для человека и агента. Все функции доски и вся доступная информация должны быть в обоих интерфейсах при одинаковых правах, включая состояния, историю, ошибки, причины остановок, журналы и результаты отдельных запусков. Через CLI должно быть можно выполнить действие и получить данные без Computer Use, чтения экрана и ручного доступа к внутренним файлам. Давай понятную справку и вывод для человека, структурированный ввод и JSON для агента. Сохраняй одинаковые проверки прав, актуальности и обязательные подтверждения. При добавлении или изменении функции обновляй оба интерфейса, документацию и автоматические проверки. При сдаче и ревью проверяй совпадение данных, результатов и ошибок в обоих направлениях. Отсутствие эквивалента блокирует приёмку изменения.
<!-- ai-taskboard:project-rules:end -->
