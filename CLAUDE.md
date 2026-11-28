# CLAUDE.md — kaspishop

Своя учётная система для магазина, который продаёт только на Kaspi.kz: склад, заказы, цены, финансы, unit-экономика.
Go-бэкенд + админка на React + Telegram-бот. Объём — до 10 000 заказов в год, один VPS.

Полная архитектура: `docs/architecture.md` (таблицы, проведение, задания J1–J18, экраны). Перед изменением схемы, проведения или заданий сверяйся с ней. Если решение меняет архитектуру, обнови документ в том же PR.

---

## Стек

- **Go 1.27**, `chi/v5`, `pgx/v5` (`pgxpool`) + `pgx-shopspring-decimal`, `Masterminds/squirrel`, `golang-migrate/v4` (iofs), `shopspring/decimal`, `excelize/v2`, `robfig/cron/v3`, `go-telegram/bot`, `log/slog`, `caarlos0/env/v11`
- **PostgreSQL 18**
- **web/**: React 19 + TypeScript + Vite, Ant Design 6 (ru_RU), TanStack Query v5, React Router v7, ECharts
- Деплой: один Docker-образ, 4 бинарника (`migrate`, `api`, `worker`, `bot`), docker compose + Caddy 2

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

```
cmd/{api,worker,bot,migrate}/main.go   только main: config → app.New → запуск
internal/
  app/            сборка зависимостей, RegisterJobs, Routes. Знает всех, его не импортирует никто
  platform/       инфраструктура без бизнес-логики
    config/  db/ (Querier, InTx, psql, проверка версии схемы)  httpx/  money/  clock/
  kaspi/          адаптеры форматов Kaspi. В БД НЕ ходят, возвращают типизированные структуры
    shopapi/  feed/  salesreport/  catalog/  storefront/
  bankstmt/       парсер выписки (1CClientBankExchange, xlsx)
  ledger/         регистры: stock/reserve/sales/money_moves, kaspi_settlements, остатки, себестоимость
  auth/ catalog/ stock/ pricing/ orders/ finance/ competitors/   домены
  reports/        только чтение, SQL по любым таблицам
  jobs/           Registry, Start/Run, advisory lock, job_runs
  notify/         outbox → таблица notifications
  bot/            команды и кнопки Telegram
migrations/       NNNNNN_name.up.sql / .down.sql + embed.go
web/              SPA; web/embed.go → //go:embed all:dist
deploy/           docker-compose.yml, compose.dev.yml, Caddyfile, .env.example
docs/             architecture.md, adr/, kaspi/ (заметки по API и файлам)
scripts/          backup.sh, anonymize (обезличивание выгрузок для testdata)
```

### Файлы внутри домена

```
internal/orders/
  model.go       типы и константы статусов
  store.go       SQL своих таблиц: squirrel для динамики, константы qXxx для тяжёлых запросов
  service.go     бизнес-операции
  posting.go     проведение документа → ledger.Replace
  sync.go        задания (сигнатура jobs.Func)
  http.go        func (s *Service) Routes(r chi.Router)
  *_test.go
```

---

## Архитектурные правила (обязательные)

### Зависимости

```
platform ← kaspi/*, bankstmt ← ledger ← catalog ← stock, pricing, orders, finance, competitors ← reports
                                                                                  все ← app ← cmd/*
```

- Домен не импортирует другой домен того же уровня. Нужны данные соседа — интерфейс в своём пакете, реализацию передаёт `app`.
- `kaspi/*` и `bankstmt` не импортируют ничего из `internal/`, кроме `platform/money` и `platform/clock`.
- Граница проверяется `depguard` в `.golangci.yml`. Не отключай его, лучше поправь зависимость.

### Учёт (по образцу 1С)

1. **Документ → проведение → движения регистров.** Остатки, резервы, деньги и взаиморасчёты — суммы движений. Никогда не пиши `UPDATE` или `INSERT` в таблицы регистров напрямую из домена: только через `ledger.Replace(ctx, tx, DocRef, Moves)`.
2. **Проведение идемпотентно**: удалить движения документа и записать заново, в одной транзакции (`db.InTx`).
3. **Заказ Kaspi проводится по текущему статусу**, а не по событию перехода.
4. **Дата продажи = `completed_at`** (выдача, `COMPLETED`). Принятие заказа даёт только резерв.
5. **Деньги по счёту Kaspi Pay — только из выписки** (`bank_lines`) или `cash_ops`, сопоставленного с выпиской. Отчёт «Продажи» разносит удержания по заказам, но денег не двигает.
6. **Позиция с несопоставленным SKU не проводится**: флаг на заказе + запись в `notifications`. Тихо пропускать нельзя.
7. Себестоимость — скользящая средняя с пересчётом. Любое проведение задним числом помечает `cost_dirty`, пересчёт делает J4. Возврат берёт себестоимость исходной продажи.

### Данные и типы

- Деньги: `numeric(14,2)` ↔ `decimal.Decimal`. **Никаких `float64` для денег и ставок.** В JSON суммы передаются строками (`"4.62"`).
- Ставки: `numeric(7,4)`, в долях (9.95 % → `0.0995`).
- Количество: `int`, все товары штучные.
- Время: `timestamptz`, в БД UTC. Показ и cron — `Asia/Qyzylorda`. Текущее время берётся только через `platform/clock`, не через `time.Now()` в бизнес-коде.
- Ключ варианта — **SKU продавца** (`variants.sku`), старые автоартикулы Kaspi лежат в `variant_sku_aliases`. Код карточки и base64-id ключами не являются. В URL и API вариант адресуется по `id`: в SKU бывает `/`.
- Бизнес-ключ заказа — `kaspi_orders.code`. `api_id` используется только для вызовов API.

### Kaspi API

- `GET /v2/orders` требует `filter[orders][creationDate][$ge]` **в миллисекундах**, не раньше `now − 14 дней`. Окно: `now − 14d + 1h`.
- Синхронизация не должна простаивать дольше 14 дней. Разрывы восстанавливаются из отчёта «Продажи» (J3).
- Комиссий и процессинга в API нет, только в Excel-отчёте «Продажи». Многопозиционный заказ в отчёте — одна строка, удержания распределяются по весу «сумма × ставка категории».
- Фид XML — полный снимок ассортимента и всегда несёт цену. Источник цены задаёт `settings.price_master` (`system` | `kaspi_cabinet`), см. `docs/architecture.md`, раздел 4.6.
- Парсер витрины (`kaspi/storefront`) — неофициальный источник. Его ошибки не должны ломать остальной учёт.

### Доступ к БД

- `platform/db.Querier` — общий интерфейс для пула и транзакции. Репозиторий: `store.New(q)`.
- squirrel (`sq.Dollar`) — для запросов из фильтров (списки, справочники, отчёты с группировками).
- Фиксированные тяжёлые запросы (проведение, остатки на дату, ОПиУ, CTE) — SQL-константы `qXxx` рядом с репозиторием.
- Сканирование: `pgx.CollectRows` + `pgx.RowToStructByName[T]`, теги `db:"..."`.

### Фоновые задания

- Задание — `jobs.Func` в своём домене, регистрируется в `app.RegisterJobs`. Расписание — в `cmd/worker`.
- Тот же реестр используется в `api` для `POST /api/v1/jobs/{name}/run` (202 + `run_id`, 409 если уже идёт).
- Не запускай задания из HTTP-хендлеров напрямую в обход `Registry`: потеряются advisory lock и `job_runs`.

### Бинарники

- `api`, `worker`, `bot` **не мигрируют схему**. При старте сверяют `schema_migrations` с последней встроенной миграцией и падают при несовпадении или `dirty`.

---

## Миграции

- Одна миграция — одно логическое изменение, всегда пара `.up.sql` + `.down.sql`.
- Применённую миграцию **не редактируй**, создай новую.
- Системные справочные данные (статьи, виды цен, склады по умолчанию) кладутся в миграции. Демо-данные — только в `scripts/seed`.
- Миграция и код, который от неё зависит, — в одном коммите.
- Новая таблица → добавь её в реестр таблиц в `docs/architecture.md` (раздел 2.1).

---

## Тесты

- Адаптеры `kaspi/*`, `bankstmt` — юнит-тесты на файлах из `testdata/`.
- Проведение, пересчёт себестоимости, сверка — интеграционные тесты на реальном Postgres (testcontainers или `task db`). Моки БД для учёта не используй.
- Деньги в тестах сравнивай через `decimal.Equal`, не через строки.
- Обязательные кейсы при изменении учёта: перепроведение без дублей, проведение задним числом, возврат, многопозиционный заказ, несопоставленный SKU.

---

## Фронтенд

- Код в `web/src/`: `api/` (клиент + `types.gen.ts`, генерируется `tygo`, руками не править), `pages/`, `components/`, `hooks/`.
- Серверное состояние — только TanStack Query. Суммы приходят строками, считать их на фронте нельзя: итоги считает бэкенд.
- Документ = экран: список + форма с табличной частью + кнопки «Провести» / «Отменить проведение».
- Мобильная адаптация обязательна для дашборда, остатков, заказов, быстрого поступления и расхода.

---

## Безопасность и данные

- Секреты только в env (`deploy/.env`, не в git). Новая переменная → добавь её в `deploy/.env.example` без значения.
- Токен Kaspi в `settings` хранится зашифрованным (AES-GCM, ключ из env).
- Пароли — argon2id. Сессия — sha256 токена в БД, cookie `HttpOnly; Secure; SameSite=Strict`.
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
- `scope` — имя пакета или области: `orders`, `ledger`, `pricing`, `finance`, `catalog`, `stock`, `kaspi`, `bot`, `web`, `migrations`, `deploy`.
- Ломающее изменение (схема без обратной совместимости, изменение API): `feat(orders)!: ...` + строка `BREAKING CHANGE:` в теле.

### Версии и релизы

- SemVer-теги `vMAJOR.MINOR.PATCH` на `main`. До первого боевого запуска — `v0.x`.
- Тег → CI собирает образ `kaspishop:<тег>` → на VPS `TAG=<тег> docker compose up -d` (сначала отработает `migrate`).
- Откат: предыдущий тег; если в релизе была миграция — сначала `migrate down N`.

### Перед коммитом

- [ ] `task lint && task test` проходят
- [ ] новая миграция имеет `.down.sql` и проверена циклом up → down → up
- [ ] изменились таблицы, задания или проведение → обновлён `docs/architecture.md`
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
