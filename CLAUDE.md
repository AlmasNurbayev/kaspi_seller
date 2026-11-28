# CLAUDE.md — kaspishop

Своя учётная система для магазина, который продаёт только на Kaspi.kz: склад, заказы, цены, финансы, unit-экономика. Несколько организаций (ИП/ТОО) со своими магазинами Kaspi.
Go-бэкенд + админка на React + Telegram-бот. Объём — до 10 000 заказов в год, один VPS.

**Что система делает и как устроена — [`docs/architecture/`](docs/architecture/README.md)**: таблицы, проведение, задания J1–J20, экраны. Здесь — только то, как работать с кодом. Документ разбит на части, читай нужную часть по оглавлению, а не всё сразу. Перед изменением схемы, проведения или заданий сверяйся с ней. Если решение меняет архитектуру, обнови документ в том же PR.

---

## Стек

Go 1.27 + PostgreSQL 18, фронт React 19 + Ant Design 6. Библиотеки с версиями и причинами выбора — [3.3](docs/architecture/03-architecture.md).

Не добавляй ORM, sqlc, goose, очереди сообщений и Redis: решения приняты (см. `docs/adr/`).

---

## Команды

```bash
task db         # поднять Postgres для разработки (deploy/compose.dev.yml)
task migrate    # go run ./cmd/migrate up
task api        # go run ./cmd/api            → :8080
task worker     # go run ./cmd/worker
task web        # npm --prefix web run dev    → Vite, proxy /api → :8080
task test       # go test ./... -race
task lint       # golangci-lint run
task build TAG=v0.1.0

# новая миграция (только так, нумерация последовательная)
migrate create -ext sql -dir migrations -seq <short_name>

# откат
go run ./cmd/migrate down 1
go run ./cmd/migrate version
```

Перед тем как сказать «готово»: `task lint && task test`, для фронта — `npm --prefix web run typecheck && npm --prefix web run lint`.

---

## Структура репозитория

Единственное описание раскладки пакетов: в `docs/architecture` её нет.

```
cmd/{api,worker,bot,migrate}/main.go   только main: config → app.New → запуск
internal/
  app/            сборка зависимостей, RegisterJobs, Routes. Знает всех, его не импортирует никто
  platform/       инфраструктура без бизнес-логики
    config/  db/ (Querier, InTx, psql, проверка версии схемы)  httpx/  money/  clock/
  kaspi/          адаптеры форматов Kaspi. В БД НЕ ходят, возвращают типизированные структуры
    shopapi/  feed/  salesreport/  catalog/  storefront/
  bankstmt/       парсер выписки (1CClientBankExchange, xlsx)
  ledger/         реестр documents, проведение/отмена, регистры, kaspi_settlements, остатки, себестоимость
  org/            организации, текущая организация запроса (X-Org-Id), доступ, Kaspi-клиент на организацию
  auth/ catalog/ stock/ pricing/ orders/ finance/ competitors/   домены
  reports/        только чтение, SQL по любым таблицам
  jobs/           Registry, Start/Run, advisory lock, job_runs
  notify/         outbox → таблица notifications
  bot/            команды и кнопки Telegram
migrations/       NNNNNN_name.up.sql / .down.sql + embed.go
web/              SPA; web/embed.go → //go:embed all:dist
deploy/           docker-compose.yml, compose.dev.yml, Caddyfile, .env.example
docs/             architecture/, adr/, kaspi_api/ (справочник API + ответы), заметки по кодам и файлам Kaspi
scripts/          backup.sh, anonymize (обезличивание выгрузок для testdata)
```

### Файлы внутри домена

```
internal/orders/
  model.go       типы и константы статусов
  store.go       SQL своих таблиц: squirrel для динамики, константы qXxx для тяжёлых запросов
  service.go     бизнес-операции
  posting.go     движения документа своего вида → ledger
  sync.go        задания (сигнатура jobs.Func)
  http.go        func (s *Service) Routes(r chi.Router)
  *_test.go
```

### Зависимости

```
platform ← kaspi/*, bankstmt ← ledger, org ← catalog ← stock, pricing, orders, finance, competitors ← reports
                                                                                       все ← app ← cmd/*
```

- Домен не импортирует другой домен того же уровня. Нужны данные соседа — интерфейс в своём пакете, реализацию передаёт `app`.
- `kaspi/*` и `bankstmt` не импортируют ничего из `internal/`, кроме `platform/money` и `platform/clock`.
- Граница проверяется `depguard` в `.golangci.yml`. Не отключай его, лучше поправь зависимость.

---

## Учёт: инварианты в коде

Смысл правил — принципы [3.2](docs/architecture/03-architecture.md) и механизмы [4.0–4.6](docs/architecture/04-posting.md). В коде они означают:

1. В регистры (`stock_moves`, `reserve_moves`, `sales_moves`, `money_moves`, `kaspi_settlements`, `prices`) пишет только `ledger`. Домен формирует движения и передаёт их в `ledger`, своих `INSERT`/`UPDATE` в регистры не делает.
2. Проведение = удалить движения документа и записать заново в одной `db.InTx`. Статус проведения — только `documents.status`. Новый регистр → добавь его в очистку движений `ledger` (4.0), иначе отмена проведения упадёт на FK.
3. Заказ Kaspi проводится по текущему статусу (таблица в 4.1), дата продажи — `completed_at`.
4. Деньги по Kaspi Pay двигают только `bank_imports` и `cash_ops` (4.4). Отчёт «Продажи» пишет удержания, но не `money_moves`.
5. Позиция с несопоставленным SKU не проводится: флаг на заказе + запись в `notifications`.
6. Любое проведение и отмена → `cost_dirty`, пересчёт делает J4. Возврат берёт себестоимость исходной продажи (4.3).
7. Запрос работает в организации из контекста (`org`), репозиторий всегда фильтрует по `org_id`. Составные FK в БД (2.2) — страховка, не замена фильтра.

---

## Типы и ключи в Go

Типы колонок БД — [2.2](docs/architecture/02-database.md). На стороне Go:

- Деньги — `decimal.Decimal`. **Никаких `float64` для денег и ставок.** В JSON суммы передаются строками (`"4.62"`). Ставки — в долях (9.95 % → `0.0995`). Количество — `int`.
- Текущее время берётся только через `platform/clock`, не через `time.Now()` в бизнес-коде. Показ и cron — `Asia/Qyzylorda`.
- SKU — ключ оффера организации: `variant_offers (org_id, sku)`, старые SKU — в `variant_sku_aliases (org_id, sku)`. Код карточки и base64-id ключами не являются. В URL и API вариант адресуется по `id`: в SKU бывает `/`.
- Заказ — `kaspi_orders (org_id, code)`. `api_id` используется только для вызовов API.

---

## Kaspi

Всё известное об API Kaspi (методы, поля, ограничения, сохранённые ответы) — [`docs/kaspi_api/README.md`](docs/kaspi_api/README.md). Проверенные ограничения API, отчётов и прайс-листа — [раздел 1](docs/architecture/01-kaspi-answers.md), деньги и сверка — [4.4](docs/architecture/04-posting.md), режимы цен — [4.6](docs/architecture/04-posting.md). Прочитай их перед правкой `kaspi/*`, `orders/sync.go`, `pricing`. Главное, на чём легко ошибиться: `creationDate[$ge]` в **миллисекундах** и не раньше `now − 14 дней`; комиссий в API нет; прайс-лист всегда несёт цену.

Парсер витрины (`kaspi/storefront`) — неофициальный источник. Его ошибки не должны ломать остальной учёт.

---

## Доступ к БД

- `platform/db.Querier` — общий интерфейс для пула и транзакции. Репозиторий домена: `store.New(q)`.
- squirrel (`sq.Dollar`) — для запросов из фильтров (списки, справочники, отчёты с группировками).
- Фиксированные тяжёлые запросы (проведение, остатки на дату, ОПиУ, CTE) — SQL-константы `qXxx` рядом с репозиторием.
- Сканирование: `pgx.CollectRows` + `pgx.RowToStructByName[T]`, теги `db:"..."`.

Пример кода — [3.6](docs/architecture/03-architecture.md).

---

## Фоновые задания

Механизм (`jobs.Registry`, advisory lock, `job_runs`, `POST /api/v1/jobs/{name}/run`) — [3.5](docs/architecture/03-architecture.md), список заданий — [5](docs/architecture/05-jobs.md). В коде:

- Задание — `jobs.Func` в своём домене (`sync.go`), регистрируется в `app.RegisterJobs`. Расписание — в `cmd/worker`.
- Не запускай задания из HTTP-хендлеров напрямую в обход `Registry`: потеряются advisory lock и `job_runs`.
- `api`, `worker`, `bot` не мигрируют схему, только сверяют версию при старте (3.5).

---

## Миграции

- Одна миграция — одно логическое изменение, всегда пара `.up.sql` + `.down.sql`.
- Применённую миграцию **не редактируй**, создай новую.
- Системные справочные данные (статьи, виды цен, склады по умолчанию) кладутся в миграции. Демо-данные — только в `scripts/seed`.
- Миграция и код, который от неё зависит, — в одном коммите.
- Новая таблица → добавь её в реестр таблиц [2.1](docs/architecture/02-database.md) и DDL в [02-schema.md](docs/architecture/02-schema.md).

---

## Тесты

- Адаптеры `kaspi/*`, `bankstmt` — юнит-тесты на файлах из `testdata/`.
- Проведение, пересчёт себестоимости, сверка — интеграционные тесты на реальном Postgres (testcontainers или `task db`). Моки БД для учёта не используй.
- Деньги в тестах сравнивай через `decimal.Equal`, не через строки.
- Обязательные кейсы при изменении учёта: перепроведение без дублей, проведение задним числом, возврат, многопозиционный заказ, несопоставленный SKU, документ чужой организации не проводится.

---

## Фронтенд

Экраны и что они пишут — [6](docs/architecture/06-screens.md).

- Код в `web/src/`: `api/` (клиент + `types.gen.ts`, генерируется `tygo`, руками не править), `pages/`, `components/`, `hooks/`.
- Серверное состояние — только TanStack Query. Суммы приходят строками, считать их на фронте нельзя: итоги считает бэкенд.
- Документ = экран: список + форма с табличной частью + кнопки «Провести» / «Отменить проведение».
- Экраны, которые должны работать с телефона, перечислены в начале раздела 6 — для них мобильная вёрстка обязательна.

---

## Секреты и данные

Схема входа, сессий и шифрования токена — [7](docs/architecture/07-security.md).

- Секреты только в env (`deploy/.env`, не в git). Новая переменная → добавь её в `deploy/.env.example` без значения.
- **Реальные выгрузки Kaspi (отчёты, выписки, каталог, ответы API) не коммитятся.** Локально они лежат в `/data/` (в `.gitignore`). В `testdata/` — только файлы, прошедшие `scripts/anonymize`: без имён, телефонов, адресов покупателей, IBAN и БИН физлиц.
- Не логируй токены, cookie, персональные данные покупателей.

---

## Git

### Ветки

- `main` — всегда собирается, проходит тесты и готов к деплою.
- Работа идёт в короткоживущих ветках от `main`: `feat/<область>-<суть>`, `fix/...`, `chore/...`, `docs/...`
  Примеры: `feat/orders-sync`, `fix/feed-sku-slash`, `chore/deps-pgx`.
- Слияние в `main` — squash merge (одна ветка = один коммит в истории).

### Коммиты — Conventional Commits

```
<type>(<scope>): <что сделано, в повелительном наклонении>

feat(orders): sync archive orders by code beyond 14-day window
fix(finance): allocate commission by rate-weighted amount
refactor(ledger): extract cost recalculation into RecalcVariant
chore(deps): bump pgx to v5.8
docs(adr): record price_master decision
```

- `type`: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `chore`, `ci`, `build`.
- `scope` — имя пакета или области: `orders`, `ledger`, `org`, `pricing`, `finance`, `catalog`, `stock`, `kaspi`, `bot`, `web`, `migrations`, `deploy`.
- Ломающее изменение (схема без обратной совместимости, изменение API): `feat(orders)!: ...` + строка `BREAKING CHANGE:` в теле.

### Версии и релизы

- SemVer-теги `vMAJOR.MINOR.PATCH` на `main`. До первого боевого запуска — `v0.x`.
- Тег → CI собирает образ `kaspishop:<тег>` → на VPS `TAG=<тег> docker compose up -d` (сначала отработает `migrate`).
- Откат: предыдущий тег; если в релизе была миграция — сначала `migrate down N`.

### Перед коммитом

- [ ] `task lint && task test` проходят
- [ ] новая миграция имеет `.down.sql` и проверена циклом up → down → up
- [ ] изменились таблицы, задания или проведение → обновлена нужная часть `docs/architecture/`
- [ ] новое архитектурное решение → ADR в `docs/adr/NNNN-<суть>.md`
- [ ] новые env → `deploy/.env.example`
- [ ] нет реальных выгрузок, секретов и персональных данных в диффе

### .gitignore (основа)

```gitignore
/bin/
/web/dist/*
!/web/dist/.gitkeep
/web/node_modules/
.env
deploy/.env
/data/
*.xlsx
!**/testdata/*.xlsx
*.dump
```

---

## Чего не делать

- Не писать в регистры в обход `ledger`.
- Не использовать `float64` для денег.
- Не вызывать `time.Now()` в бизнес-логике.
- Не добавлять зависимость между доменами одного уровня.
- Не редактировать применённые миграции.
- Не мигрировать схему из `api` / `worker` / `bot`.
- Не коммитить реальные файлы Kaspi и секреты.
- Не вводить ORM, кодогенерацию SQL, внешние очереди без ADR.
