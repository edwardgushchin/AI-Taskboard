# Действия приложения из терминала

## Данные раскрываемых разделов и событий

В таблице указано, где прочитать данные после действия. Используйте тот же профиль, проект и роль. Для сервера нужны права текущего подключения. Вызовите `desktop` с именем из столбца «Метод» и параметрами из таблиц действий ниже. Для `command` передайте имя команды первым аргументом. События проверяйте повторным чтением состояния. Сравнивайте ID, ревизию и содержимое, а при отказе — код ошибки. Открытие панели само по себе не подтверждает результат.

Например, для карточки T-0001 сравните попытку в разделе проверок и ответ на такой запрос.

```sh
ai-taskboard --project . --json check-log T-0001 last-error
```

| Источник | Путь в окне | Метод | Данные | Как проверить |
| --- | --- | --- | --- | --- |
| `source check-history` | Карточка → проверки | `command check-log` | runs, runId, name, reason, exitCode, output, nextOffset | Выбрать сбой перед успешной попыткой и дочитать вывод |
| `source draftComposer` | Менеджер → остановка приёмки | `command check-log` | runId, stage, platform, command, outcome, output | Сверить по ID запуска после перезапуска |
| `source dailySection.sheet-section` | Статистика → день | `command daily-summary` | totals, gaps, workCalendar | Сменить дату и проверить пропуски |
| `source loadDay` | День → карточка | `command daily-summary` | tasks и checkDetails по ID | Сравнить длительности за день |
| `source projectOperations.sheet-section` | Резервные копии → Операции проекта | `command recover-test-data` | dryRun, cards, pending, nextId | Сверить отчёт до подтверждения и после удаления |
| `source timeline` | Статистика проекта → хронология | `command timeline` | events, ranges, gaps | Сравнить [время сдачи, ожидания и запуска ревью](board.md#хронология-событий) |
| `source worklog-read` | Статистика проекта → журнал работы | `command worklog-read` | id, day, text | Найти запись по месяцу и ID карточки |
| `source laneTools.lane-filter` | Колонка → фильтр | `view.state` | lanePreferences | Изменить и сбросить фильтр |
| `source draftComposer.board-goal` | Менеджер → цель | `bootstrap` | Цель и её состояние | Сверить после паузы |
| `source reviewAttemptsDetails.task-details` | Карточка → попытки ревью | `command metrics` | reviews, reviewerAttempts, durationMs, tokens | Сравнить две попытки |
| `source showTask.task-details` | Ручная доска → история перемещений | `command show` | history, action, at, text | Переместить дело и найти manual-move |
| `source accepted-materials` | Карточка → материалы принятой сдачи | `command show` | materials, result.retention | Проверить происхождение и доступность файлов |
| `source task-review-files` | Карточка → материалы ревью | `command show` | artifacts, result.retention, acceptanceRepair | Сверить список сдачи и подтвердить выбор после изменения файлов при исправлении конфликта |
| `source task-git` | Карточка → Git | `command show` | git, branch, target, base | Сверить с рабочей копией |
| `source acceptance-wait-diagnostics` | Приёмка → ожидание | `command show` | acceptanceWait, paths, error | Сверить пути и причину |
| `source expertTeamSection` | Команда → переписка | `command show` | history, expertMessage | Сверить адресата и ответ |
| `source packetDetails.chat-report-details` | Чат → исходный ответ этапа | `stageRunHistory` | Сообщения и результаты этапа | Найти попытку по ID |
| `source operation.chat-run-item` | Работа → команда | `taskRunHistory` | Статус и вывод | Проверить завершившуюся команду |
| `source operation.chat-run-original` | Работа → исходная команда | `taskRunHistory` | Полная команда | Сверить длинный аргумент |
| `source flush.chat-run-group` | Работа → группа | `taskRunHistory` | Элементы запуска | Сравнить порядок операций |
| `source renderRunActivity.chat-entry` | Чат → задание | `taskRunHistory` | Текст задания | Сверить начало и конец текста |
| `source foldWork.chat-work` | Ревью → работа | `reviewerChat` | Попытки и сообщения | Загрузить предыдущую страницу |
| `source foldTechnicalDetails.chat-report-details` | Диалог → технические детали | `boardHistory` | Текст сообщения | Сверить блок под заголовком |
| `source renderCardHistory` | Сервер → история карточки | `serverBoards.action` | history с id, after, latest | Сравнить время, действие и ревизию, импортированную историю взять из refresh |
| `source renderCard` | Сервер → правка карточки | `serverBoards.refresh` | Карточки и права | Сравнить ревизию до и после edit |
| `source subscribe` | Доска → карточки | `bootstrap` | board, tasks, archived, `launchWaits[ID].reason` и `at` | Архивировать и перечитать. Сверить ожидание с подсказкой на готовой карточке. Песочные часы при `executor-busy` и `reviewer-busy`, пауза при `quota` |
| `source onDesktopView` | Окно → представление | `view.state` | project, sheet, task | Открыть и закрыть карточку |
| `source serverBoards.onDesktopView` | Сервер → представление | `serverBoards.view` | board, visible, ready | Вызвать state после фильтра |
| `source onNotificationSource` | Уведомления → источник | `openNotification` | ID уведомления | Сверить проект и карточку через view.state |
| `source onChatUpdate` | Менеджер → работа | `boardHistory` | Сообщения и операции | Дождаться окончания и сверить ответ |
| `source onUpdateChanged` | Настройки → обновления | `updateState` | candidate, phase, progress, error | Сверить этап и результат загрузки |
| `source onTheme` | Настройки → оформление | `bootstrap` | theme | Сменить тему и вернуть исходную |
| `source onProviderLimitsChanged` | Панель лимитов | `providerLimits` | Лимиты провайдера | Повторить чтение после обновления |
| `source onBoardBudgetChanged` | Проект → бюджет | `bootstrap` | dailyBudget | Сверить остаток выбранного проекта |
| `source onCommonBudgetChanged` | Профиль → бюджет | `bootstrap` | commonBudget | Сравнить состояние после расхода |

## Сценарии отдельных команд

Прямые вызовы из окна перечислены в таблице «Действия доски». Здесь сгруппированы также служебные операции. Их выполняет приложение или агент с указанной ролью. Права на чтение результата в карточке сами по себе не дают права действовать от имени исполнителя или ревьюера. Параметры и ограничения приведены в [справочнике доски](board.md) и [руководстве для агентов](agents.md).

Вместо ID подставьте номер карточки. Для вызова укажите корень через `--project`, для машинного ответа добавьте `--json`. Именованные поля передавайте объектом JSON через `--stdin` или `--input-file`. Для служебных операций указан момент вызова приложением. Проверяйте запись на тестовой доске в соответствующей роли. Не подтверждайте реальную доставку почты ради проверки.

| Команда | Вызов CLI | Место запуска и права | Ввод | Как проверить результат |
| --- | --- | --- | --- | --- |
| `workflow desktop` | `desktop ACTION` | Окно профиля, пользователь с доступом к проекту | args по таблице действий, при необходимости --profile | Сравнить view.state с активной вкладкой |
| `workflow watch` | `watch` | Открытая доска, подписка приложения | --compact по выбору, без JSON | После изменения сверить следующий снимок и revision, завершить SIGINT |
| `workflow restart` | `restart` | Перезапуск приложения, пользователь профиля | --profile с абсолютным путём либо профиль по умолчанию | После переподключения сверить проекты через bootstrap |
| `workflow auto-queue` | `auto-queue` | Доска → очередь, владелец или менеджер | revision и paused, hold, deferMerges или resumeMerges | Перечитать очередь, сверить held, paused и mergeWaits |
| `workflow start` | `start ID` | Карточка → запуск, менеджер | revision, при автоматическом запуске autoQueueRevision | Сверить status, рабочую папку или признак queued |
| `workflow resume` | `resume ID` | Менеджер → продолжить исполнителя | revision, actor manager, для ответа replyTo или ownerAnswerSequence | Проверить связь ответа и состояние запуска |
| `workflow unblock` | `unblock ID` | Менеджер → снять блокировку | revision, reason, при замене dependencies, для [одного повтора после тайм-аута](agents.md#эксперты-и-команды) retrySkillCommand | Проверить status и список зависимостей без запуска |
| `workflow pause` | `pause ID` | Исполнитель → task_record_result | revision, dependencies, reason | Сверить возвращение в очередь и ожидание зависимостей |
| `workflow block` | `block ID` | Исполнитель → task_record_result | revision, reason, condition | Сверить blocked и условие продолжения |
| `workflow progress` | `progress ID` | Исполнитель → task_record_result | summary, nextStep | Проверить сохранённый шаг и статус, у периодической задачи следующую дату |
| `workflow checklist` | `checklist ID` | Исполнитель → task_record_result | revision, index с единицы, done | Сверить соответствующий элемент subtasks |
| `workflow chat` | `chat ID` | Карточка → диалог, автор сообщения | revision, actor, text, model, effort и при наличии files | Проверить сообщение и файлы в history |
| `workflow draft-discussion` | `draft-discussion ID` | Обсуждение черновика, диспетчер приложения | phase по текущему состоянию, для привязки хода clientId и turnId | Перечитать draftDiscussion и событие перехода |
| `workflow defer-owner-question` | `defer-owner-question ID` | Диалог менеджера → task_defer_owner_question | actor manager, revision, question, reason | Сверить deferredOwnerQuestions без ответа владельца |
| `workflow draft-dependency` | `draft-dependency ID` | Менеджер → вопрос черновика | replyTo, revision, ownerSequence, ownerText, existingId или draft, reviewedMatches | Для «Да» на вопрос об одном ID сверить `subject` при `authorizeOnly: true` с `existingId`. Проверить dependencyId и sequence либо запрос выбора |
| `workflow draft-release-dependency` | `draft-release-dependency ID` | Менеджер → исправление зависимости выпуска | replyTo, revision, releaseRevision | Сверить зависимость черновика и веху выпуска |
| `workflow spawn-child` | `spawn-child ID` | Исполнитель периодической задачи → дочерняя работа | key, basis и existingId либо данные новой карточки | Повтор с тем же key возвращает прежний ID |
| `workflow message` | `message ID` | Исполнитель → сообщение менеджеру | kind, text, при ответе replyTo | Сверить sequence в manager-inbox |
| `workflow manager-inbox` | `manager-inbox` | Менеджер → уведомления | Без аргументов | Сопоставить ID и sequence непрочитанных уведомлений |
| `workflow manager-ack` | `manager-ack ID` | Менеджер → подтверждение уведомления | through, для пакета без ID массив messages из id и through | Перечитать manager-inbox и проверить исчезновение подтверждённых записей |
| `workflow manager-message` | `manager-message ID` | Менеджер → task_message | kind, text, при ответе replyTo | Проверить sequence и текст через messages |
| `workflow sync-notices` | `sync-notices` | Обновление доски, приложение | language, при необходимости profile | Сверить changed и уведомления после смены статуса |
| `workflow expert-context` | `expert-context` | Запуск чата или исполнителя, приложение | ids специализаций, includeLibrary | Проверить состав пакетов и ревизии |
| `workflow expert-message` | `expert-message ID` | Команда → team_message, участник этапа | actor, to, kind, text, при ответе replyTo | Сверить адресата и sequence через expert-inbox |
| `workflow expert-notify` | `expert-notify ID` | Доставка почты в чат, приложение от имени agent или reviewer | actor, afterSequence, reserve true для резервирования, includeMailbox для сведений о ящике | Проверить sequence, при резервировании token или busy, при отсутствии письма sequence равен null |
| `workflow expert-notify-result` | `expert-notify-result ID` | Завершение доставки в чат, тот же agent или reviewer | actor, token из expert-notify, outcome confirmed либо retry | Повторить expert-notify с прежним afterSequence. confirmed закрывает сигнал до его номера, retry разрешает повторную доставку |
| `workflow expert-reassess` | `expert-reassess ID` | Менеджер → повторная оценка плана | revision, reason, outcome editorial, reviewed или missing, при замене work и review | Проверить состояние expertPlanReview и план после оценки |
| `workflow expert-skills` | `expert-skills ID` | Загрузка плана перед работой или ревью, приложение | actor agent или reviewer, expertId, skillIds | Сверить полученные инструкции и события чтения в истории |
| `workflow expert-stage` | `expert-stage ID` | Ведущий этапа → expert_stage | actor, phase, revision, key, state, при делегировании agentId, при завершении summary и outputs | Проверить состояние попытки и все заявленные выходы |
| `workflow findings` | `findings [ID]` | Команда → team_findings, участник с доступом к карточке | query для поиска либо ID, actor и finding с symptom, environment, cause, verification | Найти запись по симптому и сверить источник и среду |
| `workflow tool-request` | `tool-request ID` | Исполнитель → запрос инструмента | server, tool, reason | Сверить запрос в уведомлениях менеджера |
| `workflow tool-grant` | `tool-grant ID` | Менеджер → назначение инструмента | revision, server, tool | Проверить назначение и доступность после перезапуска исполнителя |
| `workflow tool-revoke` | `tool-revoke ID` | Менеджер → отзыв инструмента | revision, server, tool | После перезапуска проверить отсутствие назначения |
| `workflow rules` | `rules ACTION` | Настройки проекта → правила, владелец | list без ввода. Для add, update и delete нужна сессия приложения, revision и authorization с текстом поручения владельца. Для update и delete укажите index | Перечитать list и сверить текст и версию |
| `workflow preview` | `preview ID` | Исполнитель → подготовка сдачи | --compact для снимка, token, paths и offset для страницы diff | Сверить head, tree, пути и следующую позицию |
| `workflow submit` | `submit ID` | Исполнитель → task_record_result | token, summary, checks, для Git message, для внешнего результата noChanges | Проверить статус review, результат и SHA при наличии коммита |
| `workflow project-checks` | `project-checks ACTION` | Настройки проекта → проверки, владелец профиля | show, preview или apply с --input-file для применения, см. ниже | Сверить версию и правила повторным show |
| `workflow retry-review` | `retry-review ID` | Карточка → повтор ревью, пользователь | Без ввода для чтения, revision и submission для повтора | Сверить reason и missingStages, затем состояние заявки |
| `workflow review-approve` | `review-approve ID` | Завершение независимого ревью, ревьюер | actor reviewer, revision, targetHead, reviewModeVersion, summary и evidence текущей сдачи | Проверить решение в истории либо reviewStagePause |
| `workflow review-artifact` | `review-artifact ID` | Менеджер или ревьюер → материалы сдачи | revision, source, sha256, при чтении частями offset, format | Сверить материал с контрольной суммой из review |
| `workflow review-note` | `review-note ID` | Ревью → запрос решения, ревьюер | actor reviewer, revision, targetHead, reviewModeVersion, summary, при необходимости ownerQuestion и evidence | Проверить событие review-note и причину ожидания |
| `workflow run-log` | `run-log ID` | Карточка → Работа, приложение при сохранении запуска исполнителя | entries с id, type, title, text и status, при наличии durationMs, runThreadId, budgetInterrupted | В --compact для новой записи сверить runLogSequence и history по этому номеру. Сравнить run с entries и выводом команды |
| `workflow token-usage` | `token-usage ID` | Статистика карточки, приложение после отчёта агента | id, sequence, records, при необходимости role либо пакет reports | Сверить tokenUsage и итоги metrics без двойного учёта |
| `workflow manager-status` | `manager-status` | Менеджер → цель, пользователь или агент | Без ввода, `--json` для программы | Сверить время наблюдения, причину, места, препятствия запуску (`capacityReason`), резерв и следующий шаг с раскрытой целью |
| `workflow manager-usage` | `manager-usage` | Статистика проекта, приложение после хода менеджера | Для записи id запуска (UUID), sequence, records без role, для чтения без ввода | Сверить возвращённую sequence и суммы byModel при повторном чтении |
| `workflow github-read` | `github-read` | Диалог менеджера или исполнителя → GitHub, учётная запись приложения | view account, repository либо milestone с number | Сверить репозиторий или номер, состояние и срок вехи |
| `workflow github-milestone-create` | `github-milestone-create` | Менеджер или уполномоченный исполнитель → GitHub, право записи | repository, title, необязательная dueDate | Перечитать номер и заголовок вехи |
| `workflow github-milestone-delete` | `github-milestone-delete` | Диалог менеджера → GitHub, явное поручение владельца | repository, number для просмотра связей, удаление подтверждает владелец в окне | Сверить linkedCards и snapshot, после подтверждения проверить отсутствие вехи |
| `workflow github-milestone-due` | `github-milestone-due` | Менеджер или уполномоченный исполнитель → GitHub, право записи | repository, number, dueDate в формате YYYY-MM-DD | Перечитать due_on через github-read |
| `workflow github-milestone-update` | `github-milestone-update` | Менеджер → GitHub, право записи | repository, number и изменяемые title, description или state | Перечитать изменённые поля вехи |
| `workflow milestone-batch` | `milestone-batch` | Менеджер → назначить веху группе карточек | tasks из id и revision, milestone с repository и number или null | Сверить результат каждой карточки и её milestone |
| `workflow server` | `server ROUTE` | Серверное окно → действие участника с правом на маршрут | Маршрут API, объект запроса, для изменения карточки id и revision | Сверить ответ с serverBoards.refresh или ошибку прав и ревизии |

В отчётах `token-usage` и `manager-usage` каждая запись `records` содержит `threadId`, `turnId`, `model`, признак `incomplete` и счётчики `totalTokens`, `inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `outputTokens`, `reasoningOutputTokens`. Для неизвестного счётчика передайте `null`.

Для проверки `run-log` на незавершённой тестовой карточке передайте следующий объект. В разделе «Работа» раскройте команду и сравните её заголовок и вывод с записью в истории.

```json
{"entries":[{"id":"example","type":"commandExecution","title":"node --version","status":"completed","text":"v24.14.0"}]}
```

### Операции проекта

Откройте проект и выберите «Резервные копии» → «Операции проекта». Выберите команду из таблицы «Действия доски». Если появится поле ID, укажите карточку или серверную доску. Вставьте объект JSON из ввода CLI. Под формой появятся данные результата или ошибка с кодом. При смене команды старый результат исчезает.

Для обращения через `desktop command` передайте четыре аргумента. Укажите имя операции, ID или `null`, объект параметров (без параметров — `{}`) и абсолютный путь активного проекта. Например, для просмотра очереди обслуживания на Windows замените путь в таком вводе.

```json
{"args":["maintenance",null,{},"C:\\Projects\\Board"]}
```

Манифест восстановления содержит `schema: 1`, `targetRoot`, `nextId`, отпечаток `boardIndex` и массивы `cards` и `pending`. В отпечаток входят `path`, `bytes` и `sha256`, а для карточки ещё `identity.id`. Профиль `incident: "T-0082"` принимает только три исходные тестовые карточки с известными контрольными суммами. Без профиля допустимы только отменённые тестовые карточки инцидента T-0068. Активный запуск, оставшиеся вложения или ссылки из других карточек препятствуют удалению.

Для `recover-test-data` вставьте объект с ключом `manifest` и полным манифестом инцидента. Нажмите «Проверить манифест». Даже с `apply: true` первый запрос только проверяет данные. Сверьте корень проекта, список карточек, ожидающие операции и обе контрольные суммы индекса. Правка ввода отменяет проверку. Чтобы применить манифест, нажмите «Удалить проверенные тестовые карточки» и подтвердите повторную проверку в системном диалоге. CLI принимает тот же объект с `apply: true` для применения. Требуется явный канонический путь проекта. При несовпадении отпечатков или блокировке файлов операция завершается ошибкой без удаления. После успеха проверьте `dryRun: false`, сохранённый `nextId` и отсутствие удалённых карточек в списке.

Окно запрашивает подтверждение перед удалением данных, исправлением журналов, обслуживанием, повтором проверок, сборкой и серверными операциями. Для сборки и серверного запуска укажите абсолютный путь `executable` и выберите тот же файл в системном диалоге. Для серверных операций приложение и CLI используют `AI_TASKBOARD_SERVER_URL` и `AI_TASKBOARD_SERVER_KEY` из окружения процесса. Ключ в форму не вводите.

Чтобы отложить вопрос владельцу, в диалоге менеджера укажите ID удерживаемого черновика, ревизию, номер вопроса в истории и причину. Менеджер передаёт `id`, `revision`, `question` и `reason` в `task_defer_owner_question`. В CLI используйте `defer-owner-question TASK-ID --stdin` с полями `actor: "manager"`, `revision`, `question`, `reason`. Проверьте `deferredOwnerQuestions` и причину в истории. Операция не даёт ответа за владельца.

Для длинной команды ревьюера сначала запросите `desktop reviewerChat` с ID карточки. Возьмите `attempts[].id` и `items[].reviewerOutputPosition` из одной попытки. Пример содержимого файла `args.json` для чтения вывода без диалога сохранения приведён ниже. Замените ID и позицию своими значениями.

```json
{"args":["T-0001",{"attempt":"00000000-0000-0000-0000-000000000001","position":0,"offset":0}]}
```

```sh
ai-taskboard --project . --json desktop reviewerChat --input-file args.json
```

Соединяйте строки `output`, каждый раз передавая `nextOffset` как `offset`, пока ответ содержит `nextOffset`. Доска маскирует секреты в первом ответе, включая короткий вывод и превью, и перед разбиением на страницы. Для экспорта в файл в окне по-прежнему нужно выбрать место сохранения.

## Журналы проверок

Если серия остановилась, откройте журнал проверок карточки или выполните `check-log`. Поле `attempt` объединяет шаги одного запуска серии. У каждого шага есть команда, свой `runId` и список `remaining` на момент записи. Статус `unfinished` означает, что итог ещё не записан. При отмене (`cancelled`) текущая команда также остаётся в списке. Ни один из этих статусов не расходует повтор после ошибки.

Чтобы продолжить, повторите предпросмотр с проверками в том же профиле. В журнале `decision` объясняет запуск или зачёт, а `sourceRunId` указывает на исходный результат. После сдачи откройте отчёт шага через `review-artifact`. В нём `attempt` указывает на попытку серии, в которой команда дала этот результат. Если входы изменились или доказательства утрачены, команда выполняется заново. Для независимого запуска добавьте в JSON поле `"force":true`.

```sh
echo '{"runChecks":true}' | ai-taskboard --project . --json preview T-0001 --compact --stdin
```

В карточке раскройте «Проверки проекта». Выберите запуск и нажмите «Открыть журнал» или сразу нажмите «Последняя ошибка». После успешной приёмки предупреждение исчезает, а история остаётся. Кнопка «Читать дальше» добавляет следующую часть вывода.

CLI работает при закрытом окне. Укажите тот же проект и профиль приложения (при необходимости передайте абсолютный путь через `--profile`). Без селектора команда перечисляет попытки от последней завершённой к первой. Вместо `last-error` можно передать `runId` из списка.

```sh
ai-taskboard --project . check-log T-0001
ai-taskboard --project . check-log T-0001 last-error
ai-taskboard --project . --json check-log T-0001 376911f1-727a-4496-a105-b1973e899372
```

Для следующей страницы передайте полученные `runId` и `nextOffset`. Параметр `limit` задаёт размер страницы в единицах UTF-16 (по умолчанию 16384, от 1 до 65536). Граница сдвигается вперёд для целого символа. Соединяйте `output` без разделителя, пока ответ содержит `nextOffset`.

```sh
echo '{"runId":"376911f1-727a-4496-a105-b1973e899372","offset":16384}' | ai-taskboard --project . --json check-log T-0001 --stdin
echo '{"lastError":true}' | ai-taskboard --project . --json check-log T-0001 --stdin
```

Поле `stage` различает автоматическую проверку при сдаче (`submit`), проверку перед ревью (`review`) и приёмку (`merge`). Сверяйте `targetHead`, `submitted` и `tree`. Если сдача и ревью одновременно запрашивают одну проверку, у каждой попытки свой `runId`. При общем выполнении или зачёте прежнего результата `sourceRunId` указывает исходный запуск. Поле `passed` учитывает требования правила, включая предупреждения при нулевом коде. Причина отказа находится в `reason`.

Доска скрывает распознанные секреты в тексте и JSON перед записью и перед выдачей страниц. При чтении старых журналов исходная запись остаётся без изменений.

Профиль хранит 128 последних попыток проекта, в том числе после перезапуска. Для каждой доступно до 1 048 576 единиц UTF-16 очищенного вывода. Исполнитель может ограничить вывод раньше. Поле `truncated` сообщает об обрезке независимо от разбивки на страницы. Для предыдущих 128 попыток сохраняются только идентификаторы и признак ошибки (`CHECK_LOG_EXPIRED`). Более старый, неизвестный или чужой запуск возвращает `CHECK_LOG_NOT_FOUND`. Если хранилище недоступно или повреждено, команда возвращает `CHECK_LOG_UNAVAILABLE`. Проверки, завершённые до появления истории, в список не попадают.

## Проверки проекта без окна

После `CHECKS_REQUIRED` сначала проверьте проект и профиль владельца. Команда читает настройки без запуска Electron, записи файлов и выполнения проверок.

```sh
ai-taskboard --project . --json project-checks show
```

Сверьте `project`, `profile`, версию `version` и команды в `rules`. Во всех вызовах можно указать `--profile` с абсолютным путём к доверенному каталогу данных приложения. По умолчанию CLI использует `AI_TASKBOARD_CHECK_PROFILE` или стандартный профиль приложения. Не выбирайте каталог из репозитория в качестве профиля.

| Поле или значение | Что проверить |
| --- | --- |
| `status: unconfigured` | Настроек нет, начальная версия равна 0. |
| `missing-profile` | На доске есть привязка. Выберите профиль, в котором сохранены правила. |
| `mismatch`, `different-project`, `unbound` | Сравните отпечаток `fingerprint` и ключ проекта `identity` с записью `saved`. При расхождении или отсутствии записи проверьте весь набор перед восстановлением. |
| `bound` | Привязка совпадает. Если сдача требует отчётов, выполните обязательные проверки и исправьте ошибки. |
| `missing` | Рабочие каталоги недоступны или не прошли проверку. Исправьте пути. |

Чтобы проверить маски, сохраните в `paths.json` объект `{"paths":["docs/article.md"]}`. Повторите с путём к исходнику. В `plan.applicable` попадут подходящие правила, в `plan.skipped` причина `no-match` означает отсутствие совпадений, а `disabled` — отключённое правило. Пустой план не отменяет проверку привязки.

```sh
ai-taskboard --project . --json project-checks show --input-file paths.json
```

Подготовьте в `edit.json` одну правку. Подставьте актуальную версию. Этот пример переносит рабочий каталог и начальный фрагмент масок в четырёх правилах. Сначала создайте новый каталог в проекте. Пути задавайте через `/` относительно корня. Маски без указанного префикса сохраняются.

```json
{"version":4,"from":"src/generator","to":"libs/stellardawn","indices":[0,1,2,3]}
```

Передавайте имя каталога буквально, например `app/[id]`. CLI экранирует специальные символы в новом префиксе масок. Если в имени есть фигурные скобки, измените правило вручную. Проверьте выбор файлов через `show` с полем `paths`.

Другие варианты правки

- Для восстановления привязки без изменения правил и версии используйте `{"version":4,"rebind":true}`. Если вы уже применили перенос, он обновил привязку.
- Чтобы добавить шаблон, укажите `{"version":0,"preset":"stellar","cwd":"libs/stellardawn","extra":[]}`. Вариант `rust` добавляет три команды Cargo, `stellar` добавляет к ним `deslop-please`.
- Для [проверок AI Taskboard в Node.js](../how-to/development.md#включить-проверки-nodejs) передайте `{"version":0,"preset":"taskboard","cwd":".","extra":[]}`. Замените `0` текущей версией настроек. Шаблон работает только в корне снимка и не принимает дополнительные пути.
- Для обязательного правила с этапами `review` и `merge` можно добавить в `rule` поле `"reuseReview": true`. Оно разрешает [зачесть проверку перед ревью](agents.md) при слиянии. Чтобы отключить разрешение, передайте `false` или опустите поле при замене правила.
- Индексы начинаются с нуля. Для добавления укажите длину списка, для замены — индекс существующего правила. Пример полного запроса приведён ниже. Для удаления передайте `{"version":1,"index":0,"rule":null}`.

```json
{
  "version": 0,
  "index": 0,
  "rule": {
    "name": "Rust tests",
    "mode": "required",
    "stages": ["review", "merge"],
    "cwd": "libs/stellardawn",
    "program": "cargo",
    "args": ["test", "--locked"],
    "seconds": 300,
    "patterns": ["libs/stellardawn/**/*.rs"]
  }
}
```

Получите предварительный результат без записи.

```sh
ai-taskboard --project . --json project-checks preview --input-file edit.json
```

Сравните `data.before`, `data.after` и новую привязку `data.binding`. Добавьте в тот же объект правки поле `token` со строкой из `data.token`. Выполните команду в интерактивном терминале владельца.

```sh
ai-taskboard --project . --json project-checks apply --input-file edit.json
```

Проверьте показанные команды и введите `APPLY`. Пустая строка отменяет запись. Подтвердить через канал ввода нельзя. Если проект, профиль, версия или правка изменились, заново запросите настройки и предварительный результат. После сохранения повторите `show` и получите новый предпросмотр сдачи карточки.

### Доверенный проект Rust на Windows

Включайте этот режим только для проекта, в котором доверяете **всем проверяемым изменениям**. Сборочные скрипты, тесты и код из базы сравнения могут обращаться к файлам и сети с правами вашей учётной записи. Для чужого кода оставьте изоляцию Docker.

В Windows нужны `python.exe` и `wsl.exe`, в дистрибутиве WSL нужен `python3`. В обеих средах установите Python 3.11 или новее, Rust, Cargo, rustfmt и Clippy. Для правила `rust-architecture` нужен rustc 1.92.x. Используйте одну версию инструментов в каждой среде для запуска из временной папки и из проекта.

Если служба WSL сообщает об ошибке запуска или проверка версий в WSL не отвечает 30 секунд, доска через секунду повторяет проверку версий один раз. Если сбой сохраняется, проверьте доступность дистрибутива. Доска не перезапускает его и не переходит на Docker. Отсутствие инструмента и падение теста не вызывают автоматический повтор.

Сохраните правила Cargo или набор StellarDown. Отключите другие контейнерные правила.

Для перехода на Windows и WSL `archlinux` отправьте в диалог менеджера выбранного проекта одно сообщение без цитат и вложений «Переключи проверки на Windows и WSL archlinux». Можно добавить «после готовности обеих сред». Если приложение ещё не поддерживает локальные проверки, отправьте «Переключи проверки на Windows и WSL archlinux, когда будет готова T-0780». После обновления приложение само проверит поддержку обеих платформ и доступность инструментов. Доска сохраняет поручение в профиле приложения. Чтобы отозвать его до применения, отправьте «Отмени переключение проверок на Windows и WSL archlinux». Отзыв не меняет уже применённый режим.

Менеджер может проверить и выполнить сохранённое поручение без активной вкладки. Пример для PowerShell 7 использует текущую версию профиля и пропускает предпросмотр, если режим уже включён.

```powershell
$state = (ai-taskboard --project . --json project-checks show | ConvertFrom-Json).data
if ($state.trustedRustWsl -cne 'archlinux') {
  @{version = $state.version; trustedRustWsl = 'archlinux'} |
    ConvertTo-Json | ai-taskboard --project . --json project-checks preview --stdin
}
ai-taskboard --project . --json project-checks fulfill
ai-taskboard --project . --json project-checks show
```

Команда `fulfill` сама повторяет предпросмотр и сверяет токен. Она не принимает текст поручения, имя среды или правки правил. Если инструмент недоступен, результат `pending` содержит причину. Приложение проверяет очередь при запуске и каждые 10 секунд. После ошибки инструмента оно ждёт не менее минуты до следующей фоновой попытки. Итог приходит в исходный диалог менеджера, в том числе после перезапуска. При результате `applied` проверьте в `show` значение `trustedRustWsl` и состав `rules`. Внешний Codex может проверить ранее сохранённое поручение. Создавать его через внешний Codex пока нельзя. Для заблокированных карточек см. [возврат в очередь](#возврат-в-очередь-после-восстановления-windows-и-wsl).

Для ручной настройки в файле `edit.json` укажите текущую версию из `show` и зарегистрированное имя дистрибутива, например для Arch Linux.

```json
{"version": 1, "trustedRustWsl": "Arch"}
```

Выполните описанные выше `preview` и `apply` в личном терминале. Перед подтверждением проверьте путь проекта и версии обеих сред в `local.platforms`. Если проверка сообщает об отсутствующем инструменте, установите его в указанной среде и повторите просмотр. Включение режима снимает привязку образа. Чтобы вернуться к стандартному образу, повторите процедуру с текущей версией и `"trustedRustWsl": null`.

При изменении параметров сборки, включая `RUSTFLAGS` и `CARGO_BUILD_TARGET`, повторите проверки. Используйте одинаковое окружение при запуске проверок и сдаче. Доска сравнивает отпечатки переменных отдельно для Windows и WSL.

В WSL оставьте место в `/var/tmp` выбранного дистрибутива под снимок, результаты Cargo и временные файлы тестов. При ошибке `StorageFull` или `No space left on device` проверьте свободное место на этом разделе. Проверки Windows используют временную папку Windows.

В событии `review-merge` поле `result` объясняет, почему доска не зачла отчёт перед ревью. При включённом `reuseReview` в этих случаях проверка запускается заново. При выключенном разрешении сравнение служит только для диагностики.

- `different-environment` — среда отличается. Сравните версии Node.js в CLI и Electron, платформу, архитектуру, версии инструментов и отпечаток сборки.
- `different-tree` — изменилось дерево Git. Если одновременно изменилась среда, журнал показывает `different-environment-and-tree`.
- `invalid-signature` — ключ проверки или подпись не соответствуют исходному отчёту.
- `unverified-legacy-report` — в старом отчёте нет данных о процессе запуска, а ключ проверки отличается. Нельзя определить, сменилась ли среда или нарушена целостность данных.
- `unverified-report` — доска не смогла подтвердить отчёт, например из-за отсутствия ключа подписи или несовпадения SHA-256 сохранённой копии.

### Возврат в очередь после восстановления Windows и WSL

Если работе в Git мешает только недоступность среды проверок Rust, исполнитель может передать `"recovery":"windows-wsl"` вместе с `reason` и `condition` в `block`. Ошибку теста или ручную остановку так помечать нельзя.

Если единственная причина остановки — недоступный обязательный `deslop-please`, укажите `"recovery":"deslop-please"` в `block` или `retry-checks`. Доска сверит версию установленного инструмента с версией для ревью. Для этой проверки WSL не требуется. После возврата в очередь все обязательные проверки сдачи сохраняются.

Если обязательная проверка выявила ошибку, доска запрещает автоматическое восстановление до успешной сдачи. Комментарии до и после блокировки, запись прогресса и повторная попытка без отчёта сохраняют запрет. После успешной сдачи и возврата на доработку прежняя ошибка не мешает восстановлению.

В старой карточке запись об ошибке могла сохраниться после сдачи. Доска сверяет историю перехода на ревью и отчёты обязательных проверок. Если нельзя подтвердить, что сдача прошла позже ошибки, или не хватает отчётов, автоматическое восстановление остаётся недоступным. Один успешный `preview` запрет не снимает.

Для уже заблокированной карточки менеджер сначала сверяет причину остановки и правила проекта. Пример для PowerShell из корня доски использует текущую ревизию карточки.

```powershell
$id = 'T-0390'
$card = (ai-taskboard --project . --json show $id --compact | ConvertFrom-Json).data
$card.blocked
ai-taskboard --project . --json project-checks show
```

Если препятствие одно, сохраните условие и сразу проверьте его.

```powershell
@{revision=$card.revision; recovery='windows-wsl'} | ConvertTo-Json | ai-taskboard --project . --json retry-checks $id --stdin
```

Для повторной проверки передайте только свежую `revision`. Повторная передача `recovery` заново фиксирует текущие обязательные правила. Делайте это только после согласованного изменения требований. Команда не даёт разрешение на локальный запуск и не переключает профиль.

Если конфликт уже исправлен и закоммичен, а повторную сдачу остановила недоступность среды Rust или обязательного `deslop-please`, карточка остаётся в `review` с `acceptanceRepair.phase=failed`. Ответьте на вопрос исполнителя о причине остановки. Укажите причину и условие продолжения явно.

```powershell
$card = (ai-taskboard --project . --json show $id --compact | ConvertFrom-Json).data
@{
  revision = $card.revision
  recovery = 'windows-wsl'
  reason = 'Docker запрещён в проекте'
  condition = 'Обязательные проверки Rust доступны в Windows и WSL'
} | ConvertTo-Json | ai-taskboard --project . --json retry-checks $id --stdin
```

Для `deslop-please` замените значение `recovery` в примере на `deslop-please` и укажите причину и условие для линтера.

В `acceptanceRepair.recovery.issue` указано, что мешает продолжить. Исходная причина остаётся в `acceptanceRepair.reason`. После проверки среды, ветки, исправления и материалов фаза меняется на `queued`. Исполнитель продолжает работу в той же копии, включает актуальную цель, получает новый `preview` и повторяет проверки. После сдачи фаза `checking` требует нового одобрения в режиме независимого ревью.

После исправления конфликта `acceptanceRepair.phase=checking` сохраняется и во время ожидания ответа. Даже если новая цель прошла перепроверку, открытый вопрос остаётся в силе. На доске нажмите на карточку со знаком вопроса или выберите «Открыть диалог» в результате ревью.

В `list --compact`, `show` и `review` проверьте `questionAudience`. Текст вопроса с номером N находится в записи N истории `show` (нумерация с единицы).

- При `owner` выберите номер из `openOwnerQuestionSequences` в диалоге или передайте его в `chat` как `ownerQuestionSequence`.
- При `manager` менеджер отвечает автору вопроса через `expert-message`, указывая в `replyTo` номер из `openManagerQuestionSequences`.

Ответьте отдельно на каждый открытый вопрос. После ответа владельца проверьте, остались ли вопросы менеджеру. Доска продолжит ревью, когда освободится ревьюер и позволят лимиты. Ответ не снимает другие паузы. Повторять приёмку вручную не нужно.

В авторежиме открытая доска сама повторяет проверку при старте, изменении привязки профиля и раз в минуту во время ожидания. При неудаче смотрите `blocked.condition` в ответе CLI или условие в карточке. Пауза, удержание, невыполненная зависимость или открытый вопрос задерживают возврат. После восстановления карточка переходит в `ready` и ждёт свободного места. Исполнитель продолжает в сохранённой копии, получает новый `preview` и проверяет актуальные отчёты перед сдачей.

### Локальный образ Rust

#### Подтверждение в открытой доске

Активируйте вкладку проекта. Агент может запросить смену образа через `project-checks request`. Пример для PowerShell 7 передаёт токен из `preview` в том же сеансе. Для сброса замените значение `$tag` на `$null`. Если приложение запущено с отдельным профилем, укажите один и тот же абсолютный путь в `--profile` во всех командах.

```powershell
$tag = 'demo-checks:1.100.1'
$state = ai-taskboard --project . --json project-checks show | ConvertFrom-Json
if (!$state.ok) { throw $state.error.message }
$edit = @{ version = $state.data.version; rustImage = $tag }
$plan = $edit | ConvertTo-Json | ai-taskboard --project . --json project-checks preview --stdin | ConvertFrom-Json
if (!$plan.ok) { throw $plan.error.message }
$plan.data.effectiveRustImage
$edit.token = $plan.data.token
$edit | ConvertTo-Json | ai-taskboard --project . --json project-checks request --stdin
ai-taskboard --project . --json project-checks show
```

Владелец сверяет проект, профиль, старый и новый образы и полный ID в диалоге. При сбросе приложение проверяет локальный ID стандартного образа и снимает закрепление. Выбор касается всех карточек проекта с Cargo и rust-architecture. По умолчанию выбрана отмена. Пока владелец не ответил, настройки не меняются.

При сохранении `data` содержит новую версию и прежние правила. При отмене вернётся `{"ok":true,"data":null}`. Повторное применение, изменение версии или подмена ID дают `STALE_SNAPSHOT`. Повторите просмотр. При смене вкладки вернётся `BOARD_CHANGED`, при закрытии окна — `WINDOW_CLOSED`, при отсутствии приложения — `DESKTOP_CONTROL_UNAVAILABLE`.

#### Подтверждение в личном терминале

Запустите команды из корня проекта в терминале владельца. Пример для PowerShell 7 предполагает, что доверенный образ уже есть в локальном Linux Engine. Сверьте полный ID с известным вам ID образа. Проверьте, что инструменты доступны через `/opt/rust-bin` при очищенном окружении.

```powershell
docker image inspect --format '{{.Id}}' stellardawn-checks:1.100.1-board
ai-taskboard --project . --json project-checks show
```

Для назначения и отката используйте одну функцию. Она запрашивает текущую версию и показывает результат до записи.

```powershell
function Set-ProjectRustImage($tag) {
    $state = (ai-taskboard --project . --json project-checks show | ConvertFrom-Json).data
    $edit = @{ version = $state.version; rustImage = $tag }
    $file = New-TemporaryFile
    try {
        $edit | ConvertTo-Json | Set-Content $file -Encoding utf8
        $plan = ai-taskboard --project . --json project-checks preview --input-file $file | ConvertFrom-Json
        if (!$plan.ok) {
            throw $plan.error.message
        }
        $plan.data.effectiveRustImage
        $edit.token = $plan.data.token
        $edit | ConvertTo-Json | Set-Content $file -Encoding utf8
        ai-taskboard --project . --json project-checks apply --input-file $file
    } finally {
        Remove-Item -LiteralPath $file
    }
}
Set-ProjectRustImage 'stellardawn-checks:1.100.1-board'
```

Сверьте `effectiveRustImage.tag` и `id`, затем введите `APPLY`. Повторите `show` и сравните ID с `environment.image` нового отчёта. Если образ пропал или ID изменился, восстановите проверенный образ либо подтвердите другой. Доска не скачивает образы. Выбор действует для Cargo и rust-architecture во всех карточках проекта. Команды и обязательность правил сохраняются.

Чтобы вернуть штатный тег `ai-taskboard-rust:1.92`, передайте JSON-значение `null` и снова подтвердите правку. В этом режиме `show` показывает тег без закреплённого ID.

```powershell
Set-ProjectRustImage $null
ai-taskboard --project . --json project-checks show
```

## Уточнить действующий критерий

Если `retry-review` показывает `decided` и `reviewStop.kind` равен `clarify`, менеджер может пояснить утверждённое требование. Сначала прочитайте текущую сдачу.

```sh
ai-taskboard --project . --json review T-0352 --compact
```

В приложении используйте `team_message` от имени менеджера с `id` карточки. Для CLI сохраните в `clarify.json` те же поля без `id` и добавьте `"actor": "manager"`. Замените номер в `replyTo` значением `reviewStop.sequence` и перенесите полные `submitted` и `targetHead` из ответа. Для отсутствующего идентификатора укажите `null`.

```json
{
  "actor": "manager",
  "to": "reviewer",
  "kind": "decision",
  "replyTo": 27,
  "text": "В описании уже указана платформа Windows x64. Проверьте протокол для неё.",
  "reviewClarification": {
    "submitted": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "targetHead": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  }
}
```

```sh
ai-taskboard --project . --json expert-message T-0352 --input-file clarify.json
```

После записи `review` показывает `reviewClarification` с текстом и номером запроса. Остановка снимается, ручная пауза очереди сохраняется. При повторном ответе или смене сдачи, цели либо режима перечитайте `review`. Для `run` нужен протокол в `reviewEvidence`. Вопросы владельцу и изменения требований согласуйте с владельцем.

## Повтор ревью

Для независимого ревью и режима с последующей приёмкой человеком прочитайте состояние. Окно приложения можно закрыть.

```sh
ai-taskboard --project . --json retry-review T-0352
```

В ответе `revision` обозначает ревизию, `submission` — номер события сдачи в истории, `reason` — причину остановки, `missingStages` — пропущенные этапы. В примере сохраните следующий JSON в `retry.json` только при совпадении обоих чисел.

```json
{"revision":12,"submission":24}
```

```sh
ai-taskboard --project . --json retry-review T-0352 --input-file retry.json
```

При `REVISION_CONFLICT` перечитайте карточку. При `INVALID_STATE` проверьте режим, решение, ожидание приёмки и наличие остановки. `created` показывает добавление заявки. Повторное чтение без файла различает паузу этапа (`paused`), исчерпание попыток (`exhausted`), отложенный повтор (`waiting`), устаревшую запись (`stale`), заявку (`queued`), занятый слот ревьюера (`running`), решение (`decided`) и отсутствие заявки (`idle`). Запуск проверяйте по `running` и истории `timeline T-0352`. Закрытая доска обработает заявку после открытия. Лимиты и решение остаются за штатной очередью и ревьюером.

## Вызов действий окна

Для работающего профиля можно указать абсолютный путь `--profile`. Список имён доступен и без приложения. Для проектных команд активируйте нужную доску. В Windows, Linux и macOS используйте путь проекта в формате своей ОС. Автозапуск Windows, песочница Windows и системная диктовка зависят от платформы.

```sh
ai-taskboard --project . --json desktop
ai-taskboard --project . --json desktop open
ai-taskboard --project . --json desktop view.state
```

Аргументы передавайте по порядку через `--stdin` или файл UTF-8. Пропущенный позиционный аргумент обозначьте `null`. Например, для фильтра сохраните в `args.json` следующий объект.

```json
{"args":["review",{"priority":"high","needsAnswer":false,"tags":[],"collapsed":false}]}
```

```sh
ai-taskboard --project . --json desktop view.filter --input-file args.json
```

Пустой объект настроек сбрасывает фильтр. Для переключения панели используйте `dialogue`, `work` или `background`. Поиск проверяет ID, названия и метки. Операции окна требуют доступа к профилю. При отсутствии соединения CLI возвращает `DESKTOP_CONTROL_UNAVAILABLE`, при смене доски — `BOARD_CHANGED`, при ошибке аргументов — `INVALID_INPUT`. Проверки ролей и нативные подтверждения остаются в обработчиках приложения. Запрос к серверу требует открытого окна серверных досок и прав текущего подключения.

В ответе `data` содержит результат обработчика или `null` для действий без возвращаемого значения. Для проверки изменения перечитайте указанное состояние. Проверяйте запуск по истории, обновление по `updateState`, переписку по `boardHistory`. При ошибке проверяйте `error.code` и код выхода. Не повторяйте отправку сообщения после потери соединения до сверки истории.

Если обычный вызов `desktop launchTask` без специальных параметров получил `BOARD_BUSY`, CLI сверяет карточку с активными исполнителями и очередью. С первого такого ответа на сверку отводится 15 секунд, включая паузы и ожидание блокировки. CLI повторяет только чтение. Если запуск подтверждён, команда возвращает данные карточки. Для ожидающей заявки в `data.data` также есть `queued: true`.

Подтверждение требует той же карточки в состоянии `in_progress` и записи исполнителя с точной ревизией. Подходит исходная ревизия или следующая, если её создало действие `start`, в том числе при автозапуске. При отмене, остановке или отсутствии подтверждения CLI сохраняет ошибку `BOARD_BUSY`.

## Чат, вложения и панели

Если в профиле открыто окно приветствия, можно выполнить следующие команды без открытия проекта. Приложение сначала ищет активную доску по пути `--project` (по умолчанию текущий каталог), затем первое свободное окно приветствия. Другая доска не подставляется.

```sh
ai-taskboard --json desktop openServerBoards
ai-taskboard --json desktop backupStatus
```

Для восстановления передайте в `backupRestore` идентификатор из списка копий, выберите каталог и подтвердите действие в приложении. Чтобы открыть сам список в окне, передайте `{"args":["backups"]}` в `view.panel`. Здесь также доступны `view.state`, `view.close`, `view.updateLater` и `view.menu` с `{"args":["open-recent"]}`. Последняя команда раскрывает оба уровня меню даже при закрытом меню.

В окне приветствия `view.panel` с `{"args":["settings"]}` открывает настройки приложения, а с `{"args":["statistics"]}` показывает статистику всех проектов. Для получения чисел передайте `{"args":["application-usage"]}` команде `desktop command`. На открытой доске панель статистики сначала показывает текущий проект.

Параметр `updates` запускает проверку обновлений. Если версия уже доступна, откройте её описание и закройте диалог без загрузки.

```sh
ai-taskboard --json desktop view.updateDetails
ai-taskboard --json desktop view.updateLater
```

- Имена панелей для `view.panel` приведены ниже. В общих настройках доступны внешний вид, модели и провайдеры. Поиск по веткам и экспертам можно выполнить над ответами `git-refs` и `experts`.
- В `view.chat` передайте объект с полями `pinned`, `open`, высотой в пикселях `height` и списком `quotes` из объектов `{source, comment}`. Укажите только изменяемые поля. Пустой список снимает цитаты. Прочитать состояние можно без аргументов.
- В `boardQueue` используйте `list`, `add`, `add-direct`, `recover`, `edit`, `remove`, `promote`, `move`, `retry` или `repair-attachment`. Для перемещения передайте ID сообщения, ID цели и признак размещения после цели. Перечитайте `list` для проверки порядка и ошибок файлов.
- Для проверки доступа менеджера откройте историю цели или вызовите `desktop boardHistory` с первой страницей `chat` или `work`. Если сохранённая цель активна и доска ей сейчас не управляет, доска сверяет статус с Codex. Поле `goalAccess.reason` со значением `blocked` означает, что Codex уже заблокировал цель. Точная причина неизвестна. Значение `disconnected` означает обрыв соединения самой доски. В `goalAccess.lastSuccess` указано время последнего успешного чтения через `board_list` или `task_show` в этой цели либо `null`, если время неизвестно.
- Остановите работу с этим чатом в других клиентах. Нажмите «Возобновить» в AI Taskboard или вызовите `desktop boardGoal` с аргументами `["resume", "<текст из goal.objective>"]`. Если текст цели в Codex уже изменился, доска отклонит команду без запуска хода. Проверьте текущую цель в Codex. Инструменты обслуживает клиент, который ведёт ход. В другом клиенте обработчика доски может не быть. Сверка сама по себе не запускает ход.
- В `boardRequest` передайте текст и файлы, для новой цели задайте `goal` равным `true`. Для управления целью используйте `boardGoal` с `edit`, `pause`, `resume`, `clear` или `clearDialogue`.
- Для `chatSend` передайте ID и объект с полями `model`, `effort`, `text`, `files`. В каждом файле укажите `name`, MIME-тип `type` и `bytes` в Base64 либо `link` из `fileReference`. Для `transcribeVoice` укажите массив числовых отсчётов и язык. Передавайте секреты провайдеров только через защищённый ввод.
- Для ручного повтора с проверкой версии используйте `retry-review`. Команда `desktop retryReview` повторяет действие кнопки на текущей видимой версии. Проверяйте состояние заявки отдельно.

## Операции и аргументы

| Команда | Аргументы | Результат | Доступ | Проверка |
|---|---|---|---|---|
| `desktop fileReference` | path | Ссылка на локальный файл | Профиль и проект | `Ответ board:fileLink` |
| `desktop taskResult` | id, revision, path | Файлы и строки результата | Профиль и проект | `Ответ board:taskResult` |
| `desktop openFileLink` | link | Открытие ссылки на файл | Профиль и проект | `Ответ board:openFileLink` |
| `desktop bootstrap` | — | Снимок окна | Доска или приветствие | `Ответ board:bootstrap` |
| `desktop backupStatus` | — | Состояние копий | Доска или приветствие | `Ответ backups:status` |
| `desktop backupAutomatic` | enabled | Автокопирование | Профиль и проект | `Ответ backups:automatic` |
| `desktop backupCreate` | — | Новая резервная копия | Профиль и проект | `Ответ backups:create` |
| `desktop backupRestore` | id | Восстановление копии | Доска или приветствие | `Ответ backups:restore` |
| `desktop open` | — | Открытие или активация проекта | Профиль и проект | `Ответ board:open` |
| `desktop openServerBoards` | — | Окно серверных досок | Доска или приветствие | `Ответ board:openServer` |
| `desktop boardRequest` | request, files, project, goal, immediate, id | Запрос менеджеру | Профиль и проект | `Ответ board:request` |
| `desktop boardHistory` | project, cursor, view | Страница диалога | Профиль и проект | `Ответ board:history` |
| `desktop readManagerMessages` | project, ids | Отметка о прочтении | Профиль и проект | `Ответ board:readManagerMessages` |
| `desktop openNotification` | id | Переход к источнику уведомления | Доска или приветствие | `Ответ notifications:open` |
| `desktop taskRunHistory` | id | История запусков | Профиль и проект | `Ответ board:taskRunHistory` |
| `desktop stageRunHistory` | id | История этапов | Профиль и проект | `Ответ board:stageRunHistory` |
| `desktop reviewerChat` | id, before или объект с attempt, position и необязательным offset | Чат ревьюера → вывод команды | Профиль и проект | attempts или output, offset и nextOffset |
| `desktop saveReviewerCommandOutput` | id, attempt, position | Сохранение вывода проверки | Профиль и проект | `Ответ board:saveReviewerCommandOutput` |
| `desktop boardQueue` | project, action, id, draft, goal, files, reviewModeQuestionId, quotedReferences | Изменение очереди сообщений | Профиль и проект | `Ответ board:queue` |
| `desktop boardGoal` | kind, objective | Изменение цели | Профиль и проект | `Ответ board:goal` |
| `desktop answerBoardQuestion` | id, answer | Ответ на вопрос | Профиль и проект | `Ответ board:answerQuestion` |
| `desktop taskLimits` | limits | Лимиты агентов | Доска или приветствие | `Ответ agents:limits` |
| `desktop stopOrchestrator` | — | Остановка менеджера | Профиль и проект | `Ответ board:stopOrchestrator` |
| `desktop chatModels` | — | Модели чата | Профиль и проект | `Ответ chat:models` |
| `desktop transcribeVoice` | samples, language | Текст записи | Профиль и проект | `Ответ chat:transcribeVoice` |
| `desktop windowsSpeech` | action, language | Диктовка Windows | Профиль и проект | `Ответ chat:windowsSpeech` |
| `desktop chatStop` | id | Остановка чата | Профиль и проект | `Ответ chat:stop` |
| `desktop chatSend` | id, request | Отправка сообщения | Профиль и проект | `Ответ chat:send` |
| `desktop retryDraftDiscussion` | id, unreviewed | Повтор обсуждения | Профиль и проект | `Ответ chat:retry-draft-discussion` |
| `desktop createBoard` | type | Создание проекта | Профиль и проект | `Ответ board:create` |
| `desktop openRecent` | path | Недавняя доска | Доска или приветствие | `Ответ board:recent` |
| `desktop followBoardReference` | project, board | Переход по ссылке проекта | Профиль и проект | `Ответ board:follow-reference` |
| `desktop selectTab` | project | Выбор вкладки | Профиль и проект | `Ответ board:selectTab` |
| `desktop reorderTab` | project, target, after | Новый порядок вкладок | Профиль и проект | `Ответ board:reorderTab` |
| `desktop closeTab` | project | Закрытие вкладки | Профиль и проект | `Ответ board:closeTab` |
| `desktop menuAction` | action | Действие системного меню | Доска или приветствие | `Ответ menu:action` |
| `desktop showManagerEditMenu` | canCopy, canQuote | Копирование или цитирование | Профиль и проект | `Ответ menu:manager-edit` |
| `desktop checkUpdates` | — | Проверка обновлений | Доска или приветствие | `updateState` |
| `desktop updateState` | — | Состояние обновления | Доска или приветствие | `Ответ app:updateState` |
| `desktop downloadUpdate` | version | Загрузка версии | Доска или приветствие | `updateState` |
| `desktop discardUpdate` | version | Отмена обновления | Доска или приветствие | `updateState` |
| `desktop confirmUpdate` | version | Установка версии | Доска или приветствие | `updateState` |
| `desktop command` | action, id, input, project | Операция доски | Для application-usage достаточно окна, иначе нужен проект | `Ответ board:command` |
| `desktop projectRules` | project, input | Правила проекта | Профиль и проект | `Ответ board:projectRules` |
| `desktop saveAttachment` | id, file, name | Сохранение вложения | Профиль и проект | `Ответ board:saveAttachment` |
| `desktop attachmentPreview` | id, file | Просмотр вложения | Профиль и проект | `Ответ board:attachmentPreview` |
| `desktop artifactPreview` | path | Просмотр артефакта | Профиль и проект | `Ответ board:artifactPreview` |
| `desktop runImagePreview` | id, path, reviewer | Изображение запуска | Профиль и проект | `Ответ board:runImagePreview` |
| `desktop managerImagePreview` | file | Изображение менеджера | Профиль и проект | `Ответ board:managerImagePreview` |
| `desktop saveManagerImage` | file, name | Сохранение изображения менеджера | Профиль и проект | `Ответ board:saveManagerImage` |
| `desktop saveRunImage` | id, path, reviewer | Сохранение изображения запуска | Профиль и проект | `Ответ board:saveRunImage` |
| `desktop openLink` | url | Открытие URL | Доска или приветствие | `Ответ chat:openLink` |
| `desktop readMarkdown` | id, link, source | Чтение Markdown | Профиль и проект | `Ответ board:readMarkdown` |
| `desktop openWorktree` | id | Открытие рабочей папки | Профиль и проект | `Ответ board:openWorktree` |
| `desktop revealArtifact` | id, source, sha256 | Показ артефакта | Профиль и проект | `Ответ board:revealArtifact` |
| `desktop launchTask` | id, options | Запуск исполнителя | Профиль и проект | `taskRunHistory` |
| `desktop retryReview` | id | Заявка на повтор ревью | Профиль и проект | `retry-review` |
| `desktop retryExpertReassessment` | id, revision | Повтор оценки плана | Профиль и проект | `Ответ board:retryExpertReassessment` |
| `desktop windowsLogin` | enabled | Автозапуск Windows | Доска или приветствие | `Ответ app:windowsLogin` |
| `desktop themes` | — | Список тем | Доска или приветствие | `Ответ appearance:themes` |
| `desktop setLanguage` | language | Язык | Доска или приветствие | `Ответ appearance:language` |
| `desktop setTheme` | theme | Тема | Доска или приветствие | `Ответ appearance:theme` |
| `desktop setCloseToTray` | value | Сворачивание в трей | Доска или приветствие | `Ответ app:closeToTray` |
| `desktop providerLimits` | — | Лимиты провайдеров | Доска или приветствие | `Ответ providers:limits` |
| `desktop pauseRunningCodex` | value | Пауза Codex | Доска или приветствие | `Ответ providers:pauseRunningCodex` |
| `desktop quotaResetTime` | value | Время сброса | Доска или приветствие | `Ответ providers:quotaResetTime` |
| `desktop setQuotaPlan` | provider, enabled | План квот | Доска или приветствие | `Ответ providers:quotaPlan` |
| `desktop resetCodexLimits` | account | Сброс лимитов Codex | Доска или приветствие | `Ответ providers:resetCodex` |
| `desktop codexBudget` | value | Общий бюджет | Доска или приветствие | `Ответ providers:commonBudget` |
| `desktop defaultBoardBudget` | value | Бюджет по умолчанию | Доска или приветствие | `Ответ providers:defaultBoardBudget` |
| `desktop resetCommonBudget` | project | Сброс общего бюджета | Профиль и проект | `Ответ providers:resetCommonBudget` |
| `desktop resetBoardBudget` | project | Сброс бюджета проекта | Профиль и проект | `Ответ providers:resetBoardBudget` |
| `desktop roleModelChain` | role | Модели роли | Доска или приветствие | `Ответ agents:chain` |
| `desktop setRoleModelChain` | role, chain | Сохранение моделей роли | Доска или приветствие | `Ответ agents:setChain` |
| `desktop managerModelChain` | — | Модели менеджера | Доска или приветствие | `Ответ agents:managerChain` |
| `desktop setManagerModelChain` | chain | Сохранение моделей менеджера | Доска или приветствие | `Ответ agents:setManagerChain` |
| `desktop codexStatus` | — | Состояние Codex | Доска или приветствие | `Ответ codex:status` |
| `desktop setCodexAuth` | mode, key | Авторизация Codex | Доска или приветствие | `Ответ codex:auth` |
| `desktop executionModels` | — | Модели исполнения | Доска или приветствие | `Ответ codex:executionModels` |
| `desktop setTaskAccess` | project, id, createdAt, fullAccess | Права исполнителя | Профиль и проект | `Ответ codex:taskAccess` |
| `desktop projectChecks` | project, необязательный request с version, preset, cwd, extra, save или с version, rustImage, token | Проверки проекта | Профиль и проект | `Ответ board:projectChecks` |
| `desktop setManagerAccess` | project, mode | Доступ менеджера | Профиль и проект | `Ответ codex:managerAccess` |
| `desktop chooseCodex` | — | Выбор Codex | Доска или приветствие | `Ответ codex:choose` |
| `desktop autoDetectCodex` | — | Поиск Codex | Доска или приветствие | `Ответ codex:auto` |
| `desktop setCodexWindowsSandbox` | mode | Изоляция Windows | Доска или приветствие | `Ответ codex:windowsSandbox` |
| `desktop kimiStatus` | — | Состояние Kimi | Доска или приветствие | `Ответ kimi:status` |
| `desktop kimiModels` | project | Модели Kimi | Доска или приветствие | `Ответ kimi:models` |
| `desktop setKimiAuth` | mode, key | Авторизация Kimi | Доска или приветствие | `Ответ kimi:auth` |
| `desktop chooseKimi` | — | Выбор Kimi | Доска или приветствие | `Ответ kimi:choose` |
| `desktop autoDetectKimi` | — | Поиск Kimi | Доска или приветствие | `Ответ kimi:auto` |
| `desktop serverBoards.view` | action, параметры из таблицы ниже | Представление серверного окна | Серверное окно | Состояние окна |
| `desktop serverBoards.bootstrap` | — | Начальное состояние сервера | Сервер | `Ответ serverBoards:bootstrap` |
| `desktop serverBoards.connect` | address, key | Подключение | Сервер | `Ответ serverBoards:connect` |
| `desktop serverBoards.disconnect` | — | Отключение | Сервер | `Ответ serverBoards:disconnect` |
| `desktop serverBoards.refresh` | id, after | Синхронизация | Сервер | `Ответ serverBoards:refresh` |
| `desktop serverBoards.action` | id, action, payload | Операция сервера | Сервер | `Ответ serverBoards:action` |
| `desktop serverBoards.execution` | id, action, task | Серверное исполнение | Сервер | `Ответ serverBoards:execution` |
| `desktop about.copy` | — | Копирование версии | Окно сведений | `Ответ about:copy` |
| `desktop about.close` | — | Закрытие сведений | Окно сведений | `Ответ about:close` |
| `desktop view.preview` | источник, индекс, ID сообщения очереди | Галерея и содержимое изображения | Активная доска | name, type, bytes, index, count или open |
| `desktop view.draft` | action, значение для правки | Черновик и запись голоса без отправки | Редактор активной доски | text, goal, files, voice, status |
| `desktop view.chat` | options | Размер, закрепление и цитаты чата | Доступный редактор | Параметры чата |
| `desktop view.dismiss` | — | Закрытие уведомления | Доска или приветствие | Уведомление скрыто |
| `desktop view.panel` | name, open для всплывающей панели | Открытие раздела или управление панелью | См. таблицу панелей | sheet или panel и open |
| `desktop view.template` | rust, stellar, taskboard или cancel | Открыть шаблон Rust, Rust · StellarDown или Node.js · AI Taskboard, отменить редактирование | Доска, для отмены нужен открытый редактор шаблона | Форма или список проверок в project-checks |
| `desktop view.updateDetails` | — | Показать описание версии без загрузки | Доска или приветствие, есть обновление | updateOpen, version, notes и url релиза |
| `desktop view.updateLater` | — | Отложить обновление, закрыв его диалог | Доска или приветствие | updateOpen равно false |
| `desktop view.menu` | action | Пункт меню | Окно, для archive-view и board-settings нужна доска | Ответ, `view.state` |
| `desktop view.filter` | column, options | Фильтр и сворачивание | Активная доска | Ответ, `view.state` |
| `desktop view.task` | id, dialogue | Карточка или диалог | Активная доска | Ответ, `view.state` |
| `desktop view.review` | id | Результат ревью | Активная доска | Ответ, `view.state` |
| `desktop view.search` | query | Совпадения | Активная доска | Ответ, `view.state` |
| `desktop view.state` | — | Состояние окна | Доска или приветствие | Ответ, `view.state` |
| `desktop view.work` | mode | Панель менеджера | Активная доска | Ответ, `view.state` |
| `desktop view.close` | — | Закрытие панели | Доска или приветствие | Ответ, `view.state` |
| `desktop view.more` | column | Следующие карточки | Активная доска | Ответ, `view.state` |

### Изображения и восстановление сообщения

Для просмотра сохраните в `args.json` объект `{"args":["draft",0]}` для первого изображения черновика или `{"args":["queue",1,"message-id"]}` для второго изображения сообщения. Замените `message-id` на ID из `boardQueue` с действием `list`.

```sh
ai-taskboard --project . --json desktop view.preview --input-file args.json
```

Индекс начинается с нуля и учитывает только доступные в галерее изображения. Передайте целое число JSON. Имена могут совпадать. Ответ содержит имя `name`, MIME-тип `type`, исходные байты в Base64 `bytes`, выбранный индекс `index` и число изображений `count`. Просмотр открывает выбранное изображение в окне, сохраняет черновик и очередь без изменений и ничего не отправляет. Для перехода повторите команду с другим индексом.

| Действие | Аргументы | Условие | Результат и проверка |
| --- | --- | --- | --- |
| `view.preview draft` | draft, индекс | Редактор виден, у файла есть миниатюра | Изображение из текущего черновика |
| `view.preview queue` | queue, индекс, ID | Сообщение в очереди, изображение доступно | Изображение выбранного сообщения |
| `view.preview close` | close | Активная доска | Галерея закрыта, open равен false |
| `boardQueue recover` | проект, recover, null, ключ восстановления | Прерванное сообщение, менеджер свободен | ID записи очереди или null, если восстановление уже недоступно |

Для восстановления возьмите значение `recovery` из истории `boardHistory`. Передайте в `args.json` массив аргументов в объекте `{"args":["/project","recover",null,"history-file.json"]}`. Замените первый аргумент на абсолютный путь активного проекта, последний на полученный ключ.

```sh
ai-taskboard --project . --json desktop boardQueue --input-file args.json
```

Окно перечитает очередь. Повтор для того же ключа использует существующую запись. Новый запрос через `boardRequest` не нужен. Дальнейшую обработку выполняет обычная очередь.

### Черновик менеджера

Откройте доску. Сохраните в `args.json` объект `{"args":["task","T-0352"]}`, заменив ID на существующий. Выполните команду.

```sh
ai-taskboard --project . --json desktop view.draft --input-file args.json
```

Первый элемент `args` задаёт действие, второй нужен только для правки или поиска. Каждый ответ содержит текст `text`, режим цели `goal`, имена вложений `files`, состояние записи `voice` и подпись `status`. Команды меняют открытый редактор без отправки сообщения. Для правки выйдите из просмотра архива, дождитесь завершения сохранения или диктовки и закройте диалог обновления. Если доступ к микрофону получен через 25 секунд или позже, запись из CLI не начнётся.

| Команда | Второй аргумент | Условие | Результат и проверка |
| --- | --- | --- | --- |
| `view.draft state` | Нет | Редактор доступен | Текущее содержимое и состояние микрофона |
| `view.draft text` | Строка | Доступна правка | Заменяет текст, пустая строка очищает поле |
| `view.draft tasks` | Поисковая строка | Доступно меню добавления | Открывает список подходящих карточек, включая архив |
| `view.draft task` | Точный ID | Карточка на доске или в архиве | Вставляет ID в позицию курсора или заменяет выделение либо активное упоминание |
| `view.draft goal` | true или false | Доступна правка | Включает или выключает режим цели, текущая цель проекта сохраняется |
| `view.draft files` | Массив объектов с name, type и bytes в Base64 | До 64 МиБ на файл | Заменяет вложения, пустой массив удаляет их |
| `view.draft start` | Нет | Разрешён микрофон, язык интерфейса en или ru | Запускает запись в редакторе, состояние меняется с opening на recording |
| `view.draft stop` | Нет | Идёт запись | Освобождает микрофон и начинает распознавание, состояние transcribing |
| `view.draft cancel` | Нет | Редактор доступен | Отменяет запуск, запись или распознавание без вставки текста, состояние idle |

После `{"args":["stop"]}` запрашивайте `{"args":["state"]}` до `idle`. Проверьте вставленный текст или сообщение в `status`. Через две минуты запись останавливается автоматически. В Windows редактор сначала использует системную диктовку, затем при отсутствии текста распознаёт запись, как в Linux и macOS.

### Панели окна

Передайте имя первым элементом `args`. Например, сохраните `{"args":["branches"]}` в `args.json` и выполните команду на открытой доске Git.

```sh
ai-taskboard --project . --json desktop view.panel --input-file args.json
```

Для всплывающей панели второй аргумент задаёт видимость. По умолчанию панель открывается. Повтор команды оставляет её открытой. Чтобы закрыть список веток, передайте `{"args":["branches",false]}`. Ответ содержит `panel` и `open`. Загрузка содержимого начинается при открытии. Если кнопка скрыта или заблокирована, откройте подходящую доску или закройте перекрывающий диалог. Обычные разделы возвращают `sheet` и закрываются командой `view.close`.

| Команда | Вид | Условие | Видимый результат |
| --- | --- | --- | --- |
| `view.panel branches` | Всплывающая панель | Доступна кнопка ветки Git | Ветки и метки, поле поиска при наличии ссылок |
| `view.panel automation` | Всплывающая панель | Доска с агентами | Переключатели автоматизации и паузы очереди, условия запуска менеджера и действующие отсрочки слияния |
| `view.panel merge-wait-settings` | Секция | Открыты настройки доски и есть подходящая задача Git | Раскрыть или свернуть форму отсрочки без изменения очереди |
| `view.panel limits` | Всплывающая панель | Доска или приветствие | Лимиты провайдеров |
| `view.panel agents` | Всплывающая панель | Доска | Активность агентов |
| `view.panel notifications` | Всплывающая панель | Доска или приветствие | Список уведомлений без перехода к источнику |
| `view.panel settings-menu` | Всплывающая панель | Доска или приветствие | Меню настроек и обновлений |
| `view.panel draft-add` | Всплывающая панель | Доступен редактор менеджера | Меню добавления файла, задачи и цели |
| `view.panel settings` | Раздел | Доска или приветствие | Настройки приложения |
| `view.panel experts` | Раздел | Доска | Каталог экспертов |
| `view.panel statistics` | Раздел | Доска или приветствие | Статистика проекта или приложения |
| `view.panel backups` | Раздел | Доска или приветствие | Резервные копии |
| `view.panel updates` | Раздел | Доска или приветствие | Проверка обновлений |

### Шаблоны проверок

Передайте в `desktop view.template` объект `{"args":["rust"]}`, `{"args":["stellar"]}` или `{"args":["taskboard"]}`. Редактор покажет команды шаблона. Аргумент `cancel` возвращает список без записи. Для [Node.js · AI Taskboard](../how-to/development.md#включить-проверки-nodejs) используйте `preset` со значением `taskboard`, `cwd` со значением `.` и пустой массив `extra`.

Для работы с данными вызовите `desktop projectChecks` с единственным аргументом — абсолютным путём активного проекта. Возьмите из ответа числовую версию `version`. Для предварительного просмотра добавьте вторым аргументом объект запроса. Пример файла `args.json` для проекта без сохранённых проверок в Linux.

```json
{"args":["/work/demo",{"version":0,"preset":"stellar","cwd":"src/generator","extra":[],"save":false}]}
```

```sh
ai-taskboard --project /work/demo --json desktop projectChecks --input-file args.json
```

Для обычного Rust используйте `preset` со значением `rust` и каталог `cwd` со значением `.`. В `extra` укажите дополнительные шаблоны путей строками. Проверьте список `rules`. Чтобы добавить правила, повторите запрос с актуальной версией и `save` со значением `true`, затем подтвердите запись в приложении. При отказе возвращается `null`, при успехе версия увеличивается. Устаревшая версия блокирует запись.

## Особые состояния и жесты

| Действие | Вызов и вход | Условие | Проверка |
|---|---|---|---|
| Изменение порядка правил мышью или клавишами | `projectRules`, проект и операция над правилами | Права на правила проекта | Сверьте порядок после повторного чтения |
| Перетаскивание модели | `setRoleModelChain`, роль и вся цепочка | Профиль | `roleModelChain` возвращает новый порядок |
| Перенос сообщения | `boardQueue`, проект, `move`, ID, цель, признак вставки после цели | Сообщение ещё в очереди | Порядок в `boardQueue` с `list` |
| Вставка или перенос файла | `view.draft files` для черновика, `boardRequest` или `chatSend` для отправки | Доступный файл | Имена в черновике или история переписки |
| Копирование, вставка и цитата | `view.menu` с `copy` или `paste`, `view.chat` с `quotes` | Выделение или доступный редактор | Буфер обмена или цитаты в черновике |
| Изменение высоты чата мышью или клавишами | `view.chat`, поле `height` | Доступный чат | Высота в ответе после ограничения размером окна |
| Отсрочка автоматических слияний | `command merge-wait`, без ID, поля `project, revision` и `deferMerges` или `resumeMerges` | Актуальная очередь | `auto-queue`, поле `mergeWaits` |
| Приостановка автоматической очереди | `command`, `auto-queue-pause`, без ID, поля `project, revision, paused` | Актуальная очередь | Состояние `auto-queue` |
| Возврат черновика | `command`, `return-to-draft`, ID и `revision` | Доступный переход | `show` возвращает черновик |
| Сохранение локальных изменений при приёмке | `command`, `accept`, ID и данные решения из `review` | Разрешённый режим приёмки, подтверждение | Сведения о сохранённых изменениях |
| Восстановление в отдельной рабочей папке | `command`, `restore-changes`, ID, `revision, destination` | Есть сохранённые изменения | Прочитайте путь результата |
| Конфликт с целью | `review`, затем `start` с `revision` и `resolveConflicts` | Подтверждённый конфликт, нет активного ремонта | Статус ремонта и рабочая папка |
| Прерванная приёмка или ремонт | `command`, `accept`, ID и `revision` с `cancelPending` либо `cancelRepair` | Есть соответствующая операция | Повторный `review` |
| Использование готового коммита приёмки | `command`, `accept` с полем `commit` в решении | Проверенный коммит и подтверждение | Итоговый коммит карточки |
| Повтор оценки плана | `retryExpertReassessment`, ID и ревизия | Ожидается пересмотр | Состояние плана в `show` |
| Смена обложки | `command`, `attachment-cover`, ID, `revision, file` | Изображение карточки обычной доски | Обложка в `show` |

### Представление серверного окна

Откройте окно через `desktop openServerBoards`. Команда `desktop serverBoards.view` принимает имя операции первым элементом `args`. Например, сохраните `{"args":["state"]}` в `args.json` и прочитайте состояние.

```sh
ai-taskboard --json desktop serverBoards.view --input-file args.json
```

После подключения выберите доску из `boards` запросом вида `{"args":["select","team"]}`. Дождитесь `ready: true` в ответе на `state`. В остальных действиях указывайте текущую доску, например `{"args":["filter","team","T-003"]}`. Если пользователь переключился, команда отклоняется. Изменения представления видны сразу и не меняют данные карточек.

| Действие | Аргументы после имени | Условие | Результат и проверка |
| --- | --- | --- | --- |
| `serverBoards.view state` | — | Окно открыто | Подключение connected, список boards, выбор board, готовность ready и видимые ID в visible |
| `serverBoards.view select` | id | Доска в списке | Выбранная доска в board, обновление содержимого при смене |
| `serverBoards.view archive` | id, true или false | Доска загружена | archive и список visible для архива или текущих карточек |
| `serverBoards.view filter` | id, строка | Доска загружена | filter и список visible по ID и заголовку, пустая строка сбрасывает поиск |
| `serverBoards.view chat` | id, dialogue-view или shared-chat-view | Доска загружена | Вкладка chat, сообщения доступны по правам подключения |
| `serverBoards.view section` | id, имя раздела, true или false | Доска загружена, раздел виден | section и open для создания карточки (create-card), передачи управления (transfer-owner) или настроек (server-settings) |
| `serverBoards.view history` | id, ID карточки, true или false | Карточка видима | Раскрытая или закрытая история карточки |
| `serverBoards.view edit` | id, ID карточки, true или false | Видимая карточка с доступными действиями | Раскрытый или закрытый раздел действий |

Для серверных досок `serverBoards.action` принимает идентификатор доски, имя действия и объект данных. Операции карточек — `create`, `approve`, `edit`, `assign`, `cancel`. Для `cancel` выберите доску, передайте актуальные `id` и `revision` карточки в объекте данных и подтвердите отмену в окне. При отказе ответ содержит `cancelled: true`, карточка сохраняется. Управление автоматизацией — `acquire`, `transfer`, `renewAutomation`. Для переписки доступны `send`, `sharedChatHistory`, `sharedChatSend`, `sharedChatPermission`, для истории — `history`. Локальное исполнение на серверной доске запускается и завершается через `serverBoards.execution` с `start` и `finish`. Сверяйте результат через `serverBoards.refresh` с правами текущего подключения.

## Суточная сводка проекта

В статистике текущего проекта откройте **Сводка за сутки**. Окно подставляет местную дату и системный часовой пояс. После изменения полей нажмите **Рассчитать**.

Для чтения через окно нужен доступ к работающему профилю. Активируйте в нём проект, указанный в `--project`. В примере CLI запускается из исходников приложения, а доска находится в текущем каталоге.

```powershell
'{"args":["daily-summary",null,{"date":"2026-03-01","timeZone":"Europe/Moscow"}]}' | node src/cli/main.ts --project . --json desktop command --stdin
```

В карточке и в статистике проекта раздел «Сводка за сутки» показывает [попытки и ожидания](board.md#сводка-за-сутки) за выбранный день и за всё доступное время.

После `daily-summary` передайте `null` вместо ID задачи, затем объект с двумя обязательными полями — календарной датой `date` в формате `YYYY-MM-DD` и именем зоны IANA в `timeZone`. Четвёртый аргумент необязателен. Это точный путь активного проекта для проверки выбора. Несовпадение пути, ID задачи или неверные поля дают `INVALID_INPUT`. Если у проекта нет активной вкладки ни в одном окне, CLI возвращает `BOARD_CHANGED`.

При успехе в `data.data` находятся границы суток в UTC, показатели проекта, разбивка по задачам и пробелы в наблюдениях. Без окна используйте [команду доски и описание полей](board.md#сводка-за-сутки). Она принимает тот же объект напрямую и возвращает сводку в `data`.

## Действия доски

При ошибке `INTEGRATION_CHECK_FAILED` журнал в панели менеджера раскрывает данные из `error.details` ответа `accept`, включая команду, платформу, результат, код выхода, идентификатор запуска, ревизии, дерево и вывод. Сохраните ответ для просмотра. Повторный вызов `accept` снова запускает приёмку.

Передайте в `desktop command` массив `[action, id, input, project]`. Например, `{"args":["show","T-0352"]}`. Для общих настроек используйте `null` вместо ID. Параметры `input` описаны в [справке доски](board.md). При выборе колонки в карточке обычной доски применяется `manual-move`, при перестановке колонок — `manual-columns`. Для зависимостей меняйте поля карточки через `update`. Для приёмки сохраните актуальную ревизию и цель. При конфликте проверьте `review` перед повтором.

| Операция | Команда доски | Доступ | Проверка результата |
|---|---|---|---|
| `command experts` | `experts` | Пользователь доски | Ответ, `list` или `show` |
| `command expert-get` | `expert-get` | Пользователь доски | Ответ, `list` или `show` |
| `command expert-save` | `expert-save` | Пользователь доски | Ответ, `list` или `show` |
| `command expert-skill` | `expert-skill` | Пользователь доски | Ответ, `list` или `show` |
| `command expert-plan` | `expert-plan TASK-ID --stdin` | Владелец → Операции проекта | revision, phase, lead, reason, stages и при необходимости skills и skillChecks. Сверить план этапа |
| `command expert-inbox` | `expert-inbox TASK-ID --stdin`, actor user и afterSequence | Владелец → Операции проекта | Сообщения владельца после указанного номера |
| `command create` | `create` | Пользователь доски | Ответ, `list` или `show` |
| `command manual-move` | `manual-move` | Пользователь доски | Ответ, `list` или `show` |
| `command manual-columns` | `manual-columns` | Пользователь доски | Ответ, `list` или `show` |
| `command project-usage` | `project-usage` | Пользователь доски | Ответ, `list` или `show` |
| `command daily-summary` | `daily-summary --stdin` | Пользователь активной доски, только чтение | [Суточная сводка проекта](#суточная-сводка-проекта) |
| `command recover-test-data` | `recover-test-data --stdin`, manifest, apply | Оператор проекта с доступом к файлам инцидента | project, dryRun, cards, pending, beforeIndexSha256, afterIndexSha256, nextId, preservedManagerHistory |
| `command messages` | `messages TASK-ID --stdin`, afterSequence | Читатель карточки | Входящие исполнителя после указанного номера, sequence и текст |
| `command maintenance` | `maintenance` | Читатель проекта | Очередь обслуживания. Захват и освобождение выполняет рабочий процесс |
| `command maintain` | `maintain --stdin`, attachmentsOnly | Оператор проекта | Проверить cleaned или attachmentsRemoved |
| `command worklog-migrate` | `worklog-migrate` | Оператор проекта с каноническим путём | Сверить месяцы, added, verified, sha256 и записи через worklog-read |
| `command retry-checks` | `retry-checks TASK-ID --stdin`, revision, recovery, при необходимости reason и condition | Оператор после восстановления среды | Сверить статус и ревизию карточки |
| `command build` | `build TASK-ID --stdin`, executable, args с {output} | Оператор рабочей копии Git | Проверить файлы по возвращённому path |
| `command server-import` | `server-import BOARD-ID` | Участник с правом импорта | Сравнить board, sha256, cards, attachments |
| `command server-import-chat` | `server-import-chat BOARD-ID --stdin`, source (UUID), user, client, consent | Участник с правом переноса переписки | Сверить user, client и messages |
| `command server-run` | `server-run BOARD-ID --stdin`, id, revision, executable, args | Исполнитель сервера | Проверить исход запуска и ревизию в серверной карточке |
| `command server-drain` | `server-drain BOARD-ID --stdin`, executable, args | Исполнитель сервера при активной очереди | Сверить completed с очередью после обновления |
| `command timeline` | `timeline [TASK-ID] --stdin`, фильтры attempt (UUID), from и to (UTC) | Пользователь доски, только чтение | События, диапазоны и пробелы в истории |
| `command worklog-read` | `worklog-read --stdin`, фильтры month (YYYY-MM), taskId и search | Пользователь доски, только чтение | Тексты и даты записей |
| `command metrics` | `metrics` | Пользователь доски | Ответ, `list` или `show` |
| `command init` | `init --compact` | Пользователь доски | Ответ, `list` или `show` |
| `command list` | `list --compact` | Пользователь доски | Ответ, `list` или `show` |
| `command check-log` | `check-log TASK-ID` | Пользователь доски | [Журналы проверок](#журналы-проверок) |
| `command show` | `show` | Пользователь доски | Ответ, `list` или `show` |
| `command update` | `update` | Пользователь доски | Ответ, `list` или `show` |
| `command comment` | `comment TASK-ID --stdin` | Владелец → Операции проекта | revision и text. Сверить историю |
| `command git-refs` | `git refs` | Пользователь доски | Ответ, `list` или `show` |
| `command git-switch` | `git switch` | Пользователь доски | Ответ, `list` или `show` |
| `command git-create` | `git create` | Пользователь доски | Ответ, `list` или `show` |
| `command git-detach` | `git detach` | Пользователь доски | Ответ, `list` или `show` |
| `command git-publish` | `git publish` | Пользователь доски | Ответ, `list` или `show` |
| `command git-push` | `git push` | Пользователь доски | Ответ, `list` или `show` |
| `command approve` | `approve` | Пользователь доски | Ответ, `list` или `show` |
| `command review` | `review` | Пользователь доски | Ответ, `list` или `show` |
| `command review-queue` | `review-queue` | Операции проекта | Карточки на ревью, Git и время сдачи |
| `command accept` | `accept`, ID, поля приёмки | Пользователь доски | Для продолжения после сбоя восстановления обновите `view.review`, проверьте canRecheckRepair в `review` и передайте recheckRepair равным true, revision и targetHead из ответа. Проверьте состояние через `show` |
| `command return-to-draft` | `return-to-draft` | Пользователь доски | Ответ, `list` или `show` |
| `command restore-changes` | `restore-changes` | Пользователь доски | Ответ, `list` или `show` |
| `command retain-artifacts` | `retain-artifacts` | Выбор материалов до приёмки | Список и параметры в `result.retention` |
| `command accepted-artifact` | `accepted-artifact` | Просмотр и выгрузка из завершённой или архивной карточки | Текст, PNG или байты в Base64 |
| `command attachment-cover` | `attachment cover` | Пользователь доски | Ответ, `list` или `show` |
| `command request-changes` | `request-changes` | Пользователь доски | Ответ, `list` или `show` |
| `command cancel` | `cancel` | Пользователь доски | Ответ, `list` или `show` |
| `command cleanup` | `cleanup TASK-ID --stdin`, artifacts | Операции проекта, свободная рабочая копия | Сверить результат через cleanup-status |
| `command cleanup-status` | `cleanup-status TASK-ID` | Владелец → Операции проекта | Проверить состояние рабочей копии перед очисткой |
| `command settings` | `settings` | Пользователь доски | Ответ, `list` или `show` |
| `command archive` | `archive sweep` | Пользователь доски | Ответ, `list` или `show` |
| `command doctor` | `doctor --stdin`, repair | Оператор проекта → Операции проекта | issues, recovered, cleanedArchives |
| `command doctor-stage-journal` | `doctor stage-journal TASK-ID --stdin`, phase и file | Оператор проекта → Операции проекта | Сверить sha256 перед повтором с apply и sha256 |
| `command archive-cancelled` | `archive cancelled` | Пользователь доски | Ответ, `list` или `show` |
| `command tag-color` | `tag set` | Пользователь доски | Ответ, `list` или `show` |
| `command tag-create` | `tag ensure` | Пользователь доски | Ответ, `list` или `show` |
| `command tag-merge-preview` | `tag merge-preview` | Пользователь доски | Ответ, `list` или `show` |
| `command tag-merge` | `tag merge` | Пользователь доски | Ответ, `list` или `show` |
| `command tag-assign` | `tag assign TASK-ID --stdin` | Владелец → Операции проекта | revision и tags. Проверить метки карточки |
| `command milestones` | `milestones` | Операции проекта, доступ к GitHub | Репозиторий, номера вех и сроки |
| `command milestone` | `milestone TASK-ID --stdin` | Владелец → Операции проекта | revision и milestone (repository и number или null). Проверить ссылку карточки |
| `command application-usage` | `Статистика профиля` | Доска или приветствие | Сводка по проектам |
| `command merge-wait` | `auto-queue` | Пользователь доски | Ответ или `list` |
| `command auto-queue-pause` | `auto-queue` | Пользователь доски | Ответ, `list` или `show` |

## Отсрочка слияний

Менеджер может временно отложить автоматические слияния в ветку через `board_auto_queue`. В «Авторежиме» раздел «Автослияния отложены» появляется только при действующей отсрочке. Там видны ветка, задача, причина и крайний срок. Доска сама снимет отсрочку при сдаче задачи на ревью, блокировке, отмене или истечении срока, смотря что произойдёт раньше. Для досрочного снятия нажмите «Отмена» у причины.

Для ручной отсрочки откройте «Настройки доски» и разверните «Отложить слияния». Этот раздел доступен, когда есть работающая задача Git в ветке без отсрочки. Выберите задачу, укажите причину и срок от 1 до 1440 целых минут. Нажмите «Отложить слияния». Это затронет все новые автоматические слияния в выбранную ветку.

В CLI для просмотра формы вызовите `view.menu board-settings`, затем `view.panel` с `{"args":["merge-wait-settings"]}`. Чтобы свернуть форму, передайте `{"args":["merge-wait-settings",false]}`. Управлять отсрочками через `auto-queue` можно без открытия формы.

В CLI прочитайте `auto-queue`. Менеджер использует `board_auto_queue` и поле ответа `queue`. Передайте в `auto-queue --stdin` актуальную ревизию очереди и одно изменение. Например, при ревизии 4 для работающей карточки T-0001 используйте такой ввод.

```json
{"revision":4,"deferMerges":{"id":"T-0001","minutes":30,"reason":"Сохранить ветку до сдачи"}}
```

В `mergeWaits` видны карточка, ветка `target`, причина и крайний срок `expiresAt` в UTC. Для досрочного снятия передайте новую ревизию и `resumeMerges` со значением `target`, например `refs/heads/main`. При `REVISION_CONFLICT` перечитайте очередь. Для одной ветки действует одна отсрочка. Попытка автоматической приёмки во время ожидания возвращает `MERGE_DEFERRED`. Ревью, управление целью и другие ветки продолжают работу. Паузы и удержания сохраняются.

При чтении `auto-queue` или `board_auto_queue` одобренная сдача в отложенную ветку попадает в `plan.waiting` с причиной `merge-deferred`. В `plan.next` доска предлагает доступную независимую работу. Если вершина ветки изменилась, сдача требует повторного ревью. После снятия отсрочки доска снова выбирает действие по обычным правилам очереди.

## Меню и клавиатура

Первым аргументом `desktop view.menu` укажите имя действия. Сочетания используют Ctrl или Cmd, кроме F11. Для файла и каталога вместо диалога выбора проекта доступны `desktop open` и `desktop createBoard`. Вкладки можно менять местами через `reorderTab`, как при перетаскивании и с клавиатуры. Для очереди сообщений используйте `boardQueue`, для порядка моделей — `setRoleModelChain`.

| Действие | Клавиша | Доступ | Результат и проверка |
|---|---|---|---|
| `view.menu new-window` | N | Окно | Новое окно |
| `view.menu create-project` | — | Окно | Выбор типа доски |
| `view.menu open-project` | O | Окно | Выбор каталога |
| `view.menu open-recent` | — | Окно | Список недавних проектов |
| `view.menu close-tab` | W | Окно | Закрытая вкладка |
| `view.menu close-window` | Shift+W | Окно | Закрытое окно |
| `view.menu settings` | , | Окно | Настройки приложения |
| `view.menu board-settings` | — | Доска | Параметры проекта |
| `view.menu quit` | — | Окно | Выход из приложения |
| `view.menu undo` | Z | Окно | Отмена изменения текста |
| `view.menu redo` | Shift+Z/Y | Окно | Повтор изменения текста |
| `view.menu cut` | X | Окно | Выделение вырезано в буфер |
| `view.menu copy` | C | Окно | Выделение скопировано в буфер |
| `view.menu paste` | V | Окно | Текст вставлен |
| `view.menu select-all` | A | Окно | Весь текст выделен |
| `view.menu archive-view` | — | Доска | Архив переключён, проверьте archiveView |
| `view.menu zoom-in` | + | Окно | Масштаб увеличен |
| `view.menu zoom-out` | - | Окно | Масштаб уменьшен |
| `view.menu reset-zoom` | 0 | Окно | Исходный масштаб |
| `view.menu fullscreen` | F11 | Окно | Полноэкранный режим переключён |
| `view.menu about` | — | Окно | Сведения о приложении |
