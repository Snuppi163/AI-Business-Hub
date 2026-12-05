# Развёртывание и восстановление

Развёртывание описано для GitHub и Cloudflare Free. Все настройки можно внести в мобильном браузере. Если нужный пункт скрыт в меню, включите представление сайта для компьютера. Публичный адрес `workers.dev` появится после успешного развёртывания. Анонимное demo запланировано.

## 1. Подготовьте Cloudflare

1. В панели Cloudflare выберите аккаунт на тарифе Workers Free. В Workers & Pages настройте доступный бесплатный поддомен `workers.dev`, если это первый Worker в аккаунте.
2. В панели D1 создайте пустую рабочую базу. Сохраните её имя и действительный идентификатор базы из карточки. В разделе Workers & Pages скопируйте идентификатор аккаунта. [D1 Quickstart](https://developers.cloudflare.com/d1/get-started/) · [Идентификатор аккаунта](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)
3. В API Tokens создайте токен для этого аккаунта. Выдайте права записи на Workers Scripts и D1. Названия в интерфейсе могут отображаться как Edit или Write. Для существующего Worker используйте доступное ограничение на конкретный Worker. Для первой публикации требуется право создать Worker в выбранном аккаунте. Ограничьте токен одним аккаунтом и сроком действия. Права зоны, DNS и платежей для этого процесса не требуются. [Права Workers](https://developers.cloudflare.com/workers/authorization/workers/) · [Список API-разрешений](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) · [GitHub Actions для Cloudflare](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)

## 2. Настройте окружение GitHub

1. В браузере откройте репозиторий и перейдите в **Settings → Environments → New environment**. Назовите окружение `production`.
2. В **Deployment branches and tags** разрешите развёртывание только из `main`. В **Required reviewers** добавьте владельца или назначенного ревьюера. Если вы единственный ревьюер, оставьте выключенным **Prevent self-review** для возможности подтвердить свой запуск. Для публичного репозитория GitHub поддерживает эти правила на бесплатном тарифе. [Настройка окружений GitHub](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
3. В **Environment variables** добавьте значения из Cloudflare.

| Имя | Значение |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | ID аккаунта |
| `D1_DATABASE_ID` | UUID рабочей базы |
| `D1_DATABASE_NAME` | Имя рабочей базы |
| `TURNSTILE_SITE_KEY` | Публичный ключ виджета, нужен для приёма заявок в облаке |

4. В **Environment secrets** этого же окружения добавьте `CLOUDFLARE_API_TOKEN`.
5. Для первого создания владельца сгенерируйте в менеджере паролей на телефоне случайный ключ ровно из 43 символов. Допустимы английские буквы, цифры, дефис и подчёркивание. Используйте криптографический генератор менеджера и сохраните исходный ключ в нём. Добавьте значение в **Environment secrets** как `OWNER_ACCESS_KEY`. Шаг подготовки владельца вычисляет SHA-256-отпечаток и сохраняет его в D1. Если у владельца уже есть активный ключ, повторная подготовка сохраняет прежний ключ. Рабочий Worker получает доступ только к отпечатку из D1.
6. Вводите значения секретов только в указанные поля. Храните рабочий ключ отдельно от ключей для локального тестирования.

## 3. Выполните первую публикацию

1. После принятия Pull Request убедитесь, что CI на рабочей версии завершился успешно. Откройте **Actions** и выберите **Deploy production**. Нажмите **Run workflow**, выберите `main` и включите параметр `provision_owner`. Подтвердите запуск.
2. Если у задания статус **Waiting for review**, нажмите **Review deployments**, выберите `production` и подтвердите.
3. Workflow собирает приложение, применяет отсутствующие миграции D1, подготавливает владельца по выбранному параметру и загружает Worker со Static Assets. В завершение он проверяет `/api/health`, HTML маршрута `/app` и отказ в выдаче сессии без входа. Откройте адрес `workers.dev` из результата или из **Workers & Pages → ai-business-hub → Settings → Domains & Routes**.
4. Войдите сохранённым ключом. Проверьте доступность обзора, списков и выход. Создание тестовой сделки проверяйте в изолированной тестовой базе или на согласованных владельцем тестовых данных. [Smoke-сценарии](TESTING.md)
5. После проверки удалите `OWNER_ACCESS_KEY` из GitHub **Environment secrets**. Сохранённый в менеджере ключ продолжит работать, поскольку D1 уже содержит его отпечаток. Ключ доступа самого приложения храните отдельно от Cloudflare API Token.

## Настройте приём публичных заявок

С телефона откройте панель Cloudflare и следуйте этим шагам в пределах тарифа Free.

1. Откройте **Turnstile → Add widget**. Настройте виджет для точного имени хоста Worker, включая поддомен `workers.dev`, без `https://` и пути. Данные хоста проверьте в **Workers & Pages → Worker → Settings → Domains & Routes**. Для первого Worker имя доступно после согласованной первой публикации. [Создание виджета](https://developers.cloudflare.com/turnstile/get-started/widget-management/dashboard/) · [Планы](https://developers.cloudflare.com/turnstile/plans/)
2. Скопируйте публичный **Site Key** в переменную `TURNSTILE_SITE_KEY` окружения GitHub `production`. Workflow передаёт её в настройки Worker при следующем подтверждённом запуске.
3. В панели Cloudflare откройте **Workers & Pages → Worker → Settings**. В **Variables and Secrets** добавьте `TURNSTILE_SECRET` с типом **Secret** и значением **Secret Key** того же виджета. Храните его в Cloudflare. [Secrets в Workers](https://developers.cloudflare.com/workers/configuration/secrets/)
4. Перед выдачей ссылки создайте согласованный тестовый источник в рабочем пространстве и включите приём. Проверьте форму, отправку, обработку и затем отключите источник. При отсутствии настройки защиты новые публичные заявки отклоняются с `PUBLIC_INTAKE_UNAVAILABLE`. [Облачные smoke-сценарии](TESTING.md#проверки-после-развёртывания)

В `wrangler.jsonc` уже указан триггер `* * * * *`. Подтверждённое развёртывание настраивает его вместе с Worker. Проверьте расписание в разделе триггеров Cloudflare и дождитесь автоматической обработки согласованной тестовой заявки. Изменение расписания может распространяться до 15 минут. [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

### Диагностика HTTP 503 при отправке формы

Сверьте поле `error.code` ответа API и событие `public_intake_failure` в **Workers & Pages → ai-business-hub → Observability → Live logs**. `outcome: ok` означает, что Worker завершил обработку запроса, в том числе когда он явно вернул 503. Успешное прохождение виджета в браузере подтверждает получение токена. Проверка ключа виджета и токена на сервере выполняется отдельным запросом. [Cloudflare Live Logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/) · [Siteverify](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)

| Поля журнала | Что проверить |
| --- | --- |
| `turnstile_bindings_missing` | В журнале указано наличие ключей. Сверьте `TURNSTILE_SITE_KEY` в активной версии Worker и имя секрета `TURNSTILE_SECRET` в Cloudflare. |
| `rate_limiter_binding_missing`, `rate_limiter_error`, `edge_ip_header_missing`, `edge_ip_header_invalid` | Сверьте привязку `PUBLIC_LEAD_RATE_LIMITER` и маршрут запроса через Cloudflare. |
| `siteverify_http_error`, `siteverify_rejected` | Сверьте `siteverifyStatus` и `errorCodes`. При `invalid-input-secret` проверьте, что секрет актуален и относится к тому же виджету. |
| `siteverify_request_invalid`, `siteverify_network_error`, `siteverify_timeout`, `siteverify_redirect` | Сверьте версию Worker и доступность Siteverify. При редиректе сервер завершает проверку на первом ответе. |
| `siteverify_invalid_json`, `siteverify_body_error`, `siteverify_invalid_schema`, `siteverify_identity_mismatch` | Сверьте статус и имена полей. При несовпадении идентичности проверьте разрешённый hostname виджета и соответствие формы источнику. |
| `database_storage_limit`, `database_busy` | Если код API начинается с `DATABASE_`, проверьте состояние D1. |

Для диагностики достаточно времени запроса, статуса API, `reason`, `siteverifyStatus`, `errorCodes` и имён полей. Ключи, токены, IP и содержимое запроса в диагностические события не записываются. Рабочий виджет проверяют при согласованной проверке после публикации. [Сценарий проверки](TESTING.md#проверки-после-развёртывания)

## Окружения и обновления

| Окружение | База и доступ |
| --- | --- |
| Development | Локальное постоянное состояние Wrangler, локальный тестовый владелец |
| Testing | Независимые локальные экземпляры D1 в CI и Playwright |
| Staging | Для облачной проверки выделяют отдельные Worker, D1, данные и секреты по согласованию с владельцем. CI выполняет локальную интеграционную проверку. |
| Production | Явно указанная облачная D1, только ручной workflow окружения `production` |

Для очередного обновления примите проверенный Pull Request, запишите commit SHA текущей рабочей версии и резервную отметку D1, проверьте процедуру восстановления и запустите тот же workflow без подготовки владельца. Накопленные миграции применяются последовательно. Для клиента и Worker проверяйте совместимость со старой и новой схемами на период обновления. Храните версию Worker и соответствующий commit SHA вместе с отчётом релиза.

Базовая конфигурация содержит платформенные привязки `DB`, `ASSETS` и `PUBLIC_LEAD_RATE_LIMITER`. Production workflow формирует игнорируемый Git-файл `.wrangler.production.json` с именем и ID базы из окружения и, при наличии, публичным ключом Turnstile. Локальная и облачная конфигурации используют миграции одного проекта. [Wrangler и D1](https://developers.cloudflare.com/workers/wrangler/configuration/#d1-databases) · [Миграции](https://developers.cloudflare.com/d1/reference/migrations/)

## Проверка Workers AI

1. В мобильном браузере убедитесь, что Cloudflare Workers использует тариф Free. В GitHub откройте **Settings → Environments → production → Environment variables** и добавьте `AGENT_AI_ENABLED` со значением `1`, когда будете готовы проверить облачное подключение. Скрипт сформирует привязку `AI` в конфигурации Worker. Для неё используется сам аккаунт Cloudflare. [Workers AI](https://developers.cloudflare.com/workers-ai/get-started/workers-wrangler/) · [Квоты](https://developers.cloudflare.com/workers-ai/platform/pricing/)
2. После ревью и согласования запустите подтверждаемый **Deploy production** на версии, которая содержит миграцию 0004. Проверьте в **Workers & Pages → Worker → Bindings**, что появилась привязка `AI`.
3. Войдите владельцем, откройте **AI-агенты** и нажмите **Проверить Workers AI**. Закрытый маршрут выполняет один короткий запрос с синтетическим текстом, проверяет JSON на русском и учитывает резерв в бюджете. Успешная проверка действует семь дней в этой организации. При `AI_UNAVAILABLE` проверьте привязку, аккаунт, доступность модели и лимиты. [Карточка модели](https://developers.cloudflare.com/workers-ai/models/glm-4.7-flash/)
4. После успешного smoke настройте Lead Assistant. Первый запуск лучше выполнить на согласованной синтетической заявке с включёнными подтверждениями. Сверьте категорию, приоритет, трассу, черновик и отсутствие новых клиентских записей, сделок и задач. Включайте автоматический режим отдельно после настройки бюджета.

При отсутствии или удалении переменной следующий deployment оставляет AI выключенным. Изменение настройки агента в интерфейсе позволяет запретить ему новые действия сразу. Публичный приём и обработка CRM остаются доступными при выключенном AI.

### Диагностика Lead Assistant

В карточке запуска откройте конкретную попытку. `AI_INVALID_OUTPUT` в шапке запуска обозначает отказ проверки ответа. Подробный код находится в записи вызова и в событии `lead_assistant_invalid_output` в Cloudflare Live Logs.

| Код попытки | Что произошло |
| --- | --- |
| `AI_OUTPUT_RESPONSE_JSON`, `AI_OUTPUT_ENVELOPE`, `AI_OUTPUT_TOO_LARGE` | Некорректный JSON оболочки, неожиданный формат ответа провайдера или превышение размера. |
| `AI_OUTPUT_TRUNCATED`, `AI_OUTPUT_EMPTY`, `AI_OUTPUT_REFUSED` | Модель сообщила об обрыве, вернула пустой текст или отказалась. Отказ провайдера завершает шаг. |
| `AI_OUTPUT_INVALID_JSON`, `AI_OUTPUT_ACTION_SCHEMA`, `AI_OUTPUT_ARGUMENTS` | Текст не разбирается целиком как JSON, схема действия либо аргументов отклонена. |
| `AI_OUTPUT_NATIVE_TOOL`, `AI_OUTPUT_UNKNOWN_TOOL`, `AI_OUTPUT_REPEATED_TOOL`, `AI_OUTPUT_UNEXPECTED_ACTION`, `AI_OUTPUT_EARLY_COMPLETION` | Ответ запрашивает нативный, неизвестный, повторный или внеплановый инструмент либо пытается завершить работу до записей. |

Для разбора достаточно времени, номера шага и попытки, кода и показанных счётчиков токенов. Приложение исключает содержимое заявки, промпт, аргументы и необработанный ответ из этих сообщений. Второй ответ проверяется по тем же схемам. Его вызов учитывается в бюджете.

Production запрашивает `json_object` и проверяет договорённость приложения самостоятельно. Карточка GLM‑4.7‑Flash описывает также `json_schema` с полями `name`, `schema` и `strict`. Режим реализован в адаптере для изолированных проверок и не запрашивается рабочим приложением. Публичный Playground и Worker используют отдельные точки входа. [Схема входа GLM‑4.7‑Flash](https://developers.cloudflare.com/workers-ai/models/glm-4.7-flash/sync-input.json) · [JSON Mode](https://developers.cloudflare.com/workers-ai/features/json-mode/)

## Резервное копирование и проверка восстановления

Workflow **Backup production D1** запускается вручную из защищённой `main` и использует существующее окружение `production`. Он сохраняет текущий Time Travel bookmark в черновике GitHub Release в отдельном приватном репозитории. Затем выгружает схему и данные D1, шифрует SQL и метаданные GnuPG AES-256 и загружает только зашифрованный архив. Архив повторно скачивается, проверяется и импортируется в пустую локальную D1 на Workerd в пределах GitHub runner. Проверяются SHA-256, размер SQL, целостность SQLite, внешние ключи и наличие основных таблиц. Эта база не связана с удалённым Worker или сетью.

### Настройка со смартфона

1. После появления workflow в `main` откройте GitHub в мобильном браузере. Создайте отдельный репозиторий с видимостью **Private** либо выберите существующий закрытый репозиторий для резервов. Убедитесь, что доступ к нему есть только у ответственных за восстановление. Сохраните видимость **Private** после добавления копий. [Видимость репозитория](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility)
2. В профиле GitHub откройте **Settings → Developer settings → Personal access tokens → Fine-grained tokens**. Создайте токен на короткий срок. Выберите только приватный репозиторий резервов и выдайте **Contents: Read and write**. GitHub автоматически добавляет **Metadata: Read**. [Токены GitHub](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token)
3. В репозитории приложения откройте **Settings → Environments → production**. Добавьте переменную `D1_BACKUP_REPOSITORY` со значением `владелец/репозиторий` и два **Environment secrets**. В `D1_BACKUP_GITHUB_TOKEN` сохраните токен из предыдущего шага. В `D1_BACKUP_PASSPHRASE` сохраните сгенерированный менеджером паролей случайный пароль длиной минимум 32 символа. Храните пароль для восстановления отдельно от GitHub и архива. Утрата пароля лишает доступа к этому архиву. Существующие `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `D1_DATABASE_ID` и `D1_DATABASE_NAME` берутся из того же окружения. [GitHub Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
4. Выберите окно низкой активности. Во время SQL-экспорта Cloudflare блокирует другие запросы к этой D1, включая приём заявок. Проверьте, что в Actions нет ожидающей или активной публикации. Откройте **Actions → Backup production D1 → Run workflow**, выберите `main` и отметьте подтверждение окна. Если показано **Waiting for review**, проверяющий открывает **Review deployments** и одобряет запуск для `production`. [Экспорт D1](https://developers.cloudflare.com/d1/best-practices/import-export-data/#export-an-existing-d1-database)
5. Дождитесь **Success**. Скопируйте имя приватного черновика релиза из **Summary**. В закрытом репозитории откройте **Releases** и убедитесь, что в этом черновике есть закладка, время UTC, отметка успешной проверки восстановления и файл `production-d1.tar.gz.gpg`. Оставьте релиз черновиком. При сбое сверяйте статус запуска: незавершённый черновик может содержать закладку или архив, проверка которых ещё не завершилась. Повторный запуск создаёт отдельный черновик.

Bookmark получен перед экспортом. Рабочие записи между этими операциями могут попасть в SQL позже, поэтому в метаданных указаны отдельные времена. Time Travel на Free хранит историю до семи дней, включая закладку исходной базы. SQL-архив хранится в приватном репозитории, пока владелец его сохраняет. В **Deployments** Cloudflare зафиксируйте версию действующего Worker отдельно от SHA workflow. [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

При сбое миграции остановите публикации и зафиксируйте применённые миграции и изменения после резервной отметки. Для самого восстановления потребуется решение владельца о точке возврата и переносе более новых записей. Time Travel восстанавливает исходную базу. Для повторной репетиции SQL используйте отдельную пустую D1 без сетевой точки входа и рабочих привязок. При совместимой схеме старую версию Worker можно вернуть через **Workers & Pages → Worker → Deployments → Rollback**. [Восстановление D1](https://developers.cloudflare.com/d1/reference/time-travel/) · [Откат Worker](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

## Восстановление ключа владельца

При компрометации ключа одного завершения сессий недостаточно. Первичная настройка сохраняет владельца с идентификаторами `primary-workspace` и `primary-owner`. Владелец согласует отзыв, проверяет целевую базу и выполняет действие через D1 Console со своего аккаунта. Для иных пользователей идентификаторы определяет оператор по членству.

1. В панели D1 откройте рабочую базу и проверьте её имя и ID. Сохраните резервную отметку. На вкладке Console выполните запрос и убедитесь, что он относится к вашему первому владельцу. Результат содержит только количество ключей.

~~~sql
SELECT count(*) AS active_keys
FROM access_keys
WHERE organization_id = 'primary-workspace'
  AND user_id = 'primary-owner'
  AND revoked_at IS NULL
  AND (expires_at IS NULL OR expires_at > unixepoch());
~~~

2. После подтверждения владельцем отзовите активные ключи этого участника. Сервер отклоняет все сессии, связанные с отозванным ключом.

~~~sql
UPDATE access_keys
SET revoked_at = unixepoch()
WHERE organization_id = 'primary-workspace'
  AND user_id = 'primary-owner'
  AND revoked_at IS NULL
  AND (expires_at IS NULL OR expires_at > unixepoch());
~~~

3. Используйте новый случайный ключ и запустите **Deploy production** с параметром `provision_owner`. Проверьте вход с новым ключом и отказ со старым. Удалите временный секрет `OWNER_ACCESS_KEY` из окружения GitHub после проверки. При восстановлении старого состояния D1 повторно проверьте, что ранее отозванные ключи и сессии остаются отозванными.
