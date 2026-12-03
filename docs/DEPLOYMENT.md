# Развёртывание и восстановление

Развёртывание первого этапа описано для GitHub и Cloudflare Free. Все настройки можно внести в мобильном браузере. Если нужный пункт скрыт в меню, включите представление сайта для компьютера. Публичный адрес `workers.dev` появится после успешного развёртывания. Приложение включает закрытую CRM. Анонимное demo запланировано.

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
3. В панели Cloudflare откройте **Workers & Pages → Worker → Settings**. В **Variables and Secrets** добавьте `TURNSTILE_SECRET` с типом **Secret** и значением **Secret Key** виджета. Храните его в Cloudflare. [Secrets в Workers](https://developers.cloudflare.com/workers/configuration/secrets/)
4. Перед выдачей ссылки создайте согласованный тестовый источник в рабочем пространстве и включите приём. Проверьте форму, отправку, обработку и затем отключите источник. При отсутствии настройки защиты новые публичные заявки отклоняются с `PUBLIC_INTAKE_UNAVAILABLE`. [Облачные smoke-сценарии](TESTING.md#проверки-после-развёртывания)

В `wrangler.jsonc` уже указан триггер `* * * * *`. Подтверждённое развёртывание настраивает его вместе с Worker. Проверьте расписание в разделе триггеров Cloudflare и дождитесь автоматической обработки согласованной тестовой заявки. Изменение расписания может распространяться до 15 минут. [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

## Окружения и обновления

| Окружение | База и доступ |
| --- | --- |
| Development | Локальное постоянное состояние Wrangler, локальный тестовый владелец |
| Testing | Независимые локальные экземпляры D1 в CI и Playwright |
| Staging | Для облачной проверки выделяют отдельные Worker, D1, данные и секреты по согласованию с владельцем. CI выполняет локальную интеграционную проверку. |
| Production | Явно указанная облачная D1, только ручной workflow окружения `production` |

Для очередного обновления примите проверенный Pull Request, запишите commit SHA текущей рабочей версии и резервную отметку D1, проверьте процедуру восстановления и запустите тот же workflow без подготовки владельца. Накопленные миграции применяются последовательно. Для клиента и Worker проверяйте совместимость со старой и новой схемами на период обновления. Храните версию Worker и соответствующий commit SHA вместе с отчётом релиза.

Базовая конфигурация содержит платформенные привязки `DB`, `ASSETS` и `PUBLIC_LEAD_RATE_LIMITER`. Production workflow формирует игнорируемый Git-файл `.wrangler.production.json` с именем и ID базы из окружения и, при наличии, публичным ключом Turnstile. Локальная и облачная конфигурации используют миграции одного проекта. [Wrangler и D1](https://developers.cloudflare.com/workers/wrangler/configuration/#d1-databases) · [Миграции](https://developers.cloudflare.com/d1/reference/migrations/)

Workers AI относится к следующему этапу. Для его облачной проверки понадобится выделенный Worker, собственный AI binding и внутренний лимит вызовов после реализации рантайма. Официальная инструкция описывает добавление привязки. [Workers AI](https://developers.cloudflare.com/workers-ai/get-started/workers-wrangler/)

## Резервное копирование и проверка восстановления

1. До изменения production сохраните отметку D1 Time Travel и версию Worker. На Free Time Travel хранит историю до семи дней. Запишите дату в UTC. [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
2. При необходимости сделайте SQL-экспорт в закрытое, шифруемое хранилище. Изолированный терминал в Codex Cloud может запускать Wrangler с временно выданными учётными данными через безопасные переменные окружения. Экспорт блокирует другие запросы к D1 на время выполнения, поэтому выбирайте согласованное окно. В примере переменные заранее задаёт оператор. [Экспорт и импорт D1](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

~~~sh
npx wrangler d1 time-travel info "$D1_DATABASE_NAME"
npx wrangler d1 export "$D1_DATABASE_NAME" --remote --output="$AI_HUB_PRIVATE_BACKUP_PATH"
~~~

3. Для проверки восстановления создайте отдельную пустую D1, убедитесь в имени цели, импортируйте SQL в неё и подключите её к изолированному тестовому Worker. Учитывайте порядок таблиц с внешними ключами и миграционный журнал, который вернулся в экспорте. Сверьте число клиентов, сделок и заявок по организациям, связи задач, события, счётчики и ключи повторов. Зафиксируйте время и результат проверки. Держите копию в закрытом хранилище. [Импорт D1](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

~~~sh
npx wrangler d1 execute "$AI_HUB_RECOVERY_DATABASE" --remote --file="$AI_HUB_PRIVATE_BACKUP_PATH"
~~~

4. Если произошёл сбой миграции, остановите дальнейшие развёртывания и зафиксируйте, какие миграции применились и какие записи созданы после резервной отметки. При совместимой схеме можно вернуть предыдущую версию Worker через **Workers & Pages → Worker → Deployments → Rollback**. Для восстановления рабочих данных требуется решение владельца и проверенная процедура переноса записей, которые могли появиться после выбранной отметки. Возврат версии Worker и восстановление D1 выполняются отдельно. [Откат Worker](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) · [Восстановление D1](https://developers.cloudflare.com/d1/reference/time-travel/)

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
