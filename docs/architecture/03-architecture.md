[← Оглавление](README.md)

# 3. Общая архитектура

## 3.1. Компоненты

```
                 ┌──────────────────────────── VPS (docker compose) ───────────────────────────┐
  Браузер /      │   Caddy 2 (TLS, gzip)                                                       │
  телефон ──────►│     ├── /            → api: React SPA (embed.FS)                            │
                 │     ├── /api/v1/*    → api: HTTP API (chi)                                   │
  Kaspi (раз в   │     └── /feed/{token}/kaspi.xml → api: XML прайс-лист (кэш)                 │
  60 мин) ──────►│                                                                             │
                 │   migrate  — разовый запуск ПЕРЕД остальными: golang-migrate up, выход      │
                 │   api      — HTTP API, SPA, прайс-лист, POST /api/v1/jobs/{name}/run (ручной запуск)│
  Telegram ◄────►│   worker   — планировщик: cron → реестр заданий (advisory lock, job_runs)   │
                 │   bot      — long polling, команды, рассылка из таблицы notifications       │
                 │                                                                             │
                 │   PostgreSQL 18  ◄── pg_dump ночью → внешнее хранилище                       │
                 └─────────────────────────────────────────────────────────────────────────────┘
                          │                       │                         │
                  Kaspi Shop API          kaspi.kz витрина           Файлы от пользователя:
                  (заказы, импорт,        (цены конкурентов          отчёт «Продажи» xlsx,
                   nct)                    и свои, неофициально)     выписка 1C/xlsx, каталог xlsx
```

Четыре бинарника из одного модуля и одного Docker-образа: `migrate`, `api`, `worker`, `bot`. Общий код (пул БД, репозитории, сервисы, реестр заданий) лежит в `internal/`. Каждый бинарник собирает только то, что ему нужно ([раздел 3.5](03-architecture.md)).

При 10 000 заказов в год (~30 в день, ~60 000 движений в год) хватает одного VPS на 2 vCPU / 2–4 ГБ. Партиционирование, очереди и кэши не нужны.

## 3.2. Принципы (по образцу 1С)

1. **Документ → проведение → движения регистров.** Остаток, резерв, деньги, взаиморасчёты — это суммы движений. Руками они не правятся.
2. **Проведение идемпотентно**: удалить движения документа и записать заново в одной транзакции. Перепроведение безопасно.
3. **Заказ Kaspi проводится по текущему статусу, а не по событию**: движения пересчитываются из состояния заказа при каждой синхронизации. Повторная синхронизация или пропущенный промежуточный статус не ломают учёт.
4. **SKU продавца = ключ оффера организации**: `(org_id, sku)` → вариант через `variant_offers`, старые SKU лежат в алиасах организации. Внутри системы вариант адресуется по `id` и своему артикулу. Код карточки и base64-id ключами не являются.
5. **Деньги по счёту Kaspi Pay — только из выписки** (или ручного документа, который потом сопоставится с выпиской). Отчёт «Продажи» даёт разбивку по заказам, но денег не двигает.
6. **Дата продажи = дата выдачи (`COMPLETED`)**: в этот момент Kaspi Касса пробивает чек. Принятие заказа — только резерв.
7. **Один реестр документов** (как журнал документов в 1С). Вид, номер, дата и **статус проведения** любого документа хранятся в `documents`. Таблицы видов — расширения 1:1 со своими реквизитами. Регистры ссылаются на `documents` внешним ключом, который допускает движения только у проведённого документа ([раздел 4.0](04-posting.md)).
8. **Несколько организаций** (как «Организации» в 1С). Номенклатура, контрагенты и статьи общие. Склады, счета, документы, движения, цены, себестоимость, настройки Kaspi и прайс-лист — свои у каждой организации. Составные внешние ключи не дают документу одной организации записать движение по складу или счёту другой ([раздел 2.2](02-database.md)).

## 3.3. Стек

Версии — актуальные на ноябрь 2026. Точные патч-версии фиксируются в `go.mod` / `package-lock.json` при старте проекта.

| Слой        | Выбор                                                                                                                 | Почему                                                                                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Язык        | **Go 1.27** (`go 1.27` в `go.mod`)                                                                                    | вышел 19.08.2026; generic methods, `encoding/json/v2`, `log/slog` в stdlib                                                                                                                             |
| HTTP        | `github.com/go-chi/chi/v5`                                                                                            | роутер + middleware на `net/http`                                                                                                                                                                      |
| Драйвер БД  | `github.com/jackc/pgx/v5` (`pgxpool`) + `github.com/jackc/pgx-shopspring-decimal`                                     | `numeric` ↔ `decimal.Decimal` без потерь                                                                                                                                                               |
| SQL-билдер  | **`github.com/Masterminds/squirrel`** (v1.5)                                                                          | динамические фильтры, сортировка, пагинация списков и отчётов; без кодогенерации. Тяжёлые запросы (проведение, пересчёт себестоимости, отчёты с CTE) — SQL-константы рядом с репозиторием ([раздел 3.6](03-architecture.md)) |
| Миграции    | **`github.com/golang-migrate/migrate/v4`** (v4.20), драйвер `database/pgx/v5`, источник `source/iofs`                 | **отдельный бинарник** `cmd/migrate`, миграции встроены через `embed.FS`                                                                                                                               |
| Деньги      | `github.com/shopspring/decimal`                                                                                       | точная арифметика                                                                                                                                                                                      |
| Excel       | `github.com/xuri/excelize/v2`                                                                                         | отчёт «Продажи», каталог, выгрузка отчётов                                                                                                                                                             |
| Планировщик | `github.com/robfig/cron/v3` + `pg_try_advisory_lock`                                                                  | без внешних очередей                                                                                                                                                                                   |
| Бот         | `github.com/go-telegram/bot`                                                                                          | long polling, inline-кнопки                                                                                                                                                                            |
| Пароли      | `golang.org/x/crypto/argon2` (argon2id)                                                                               |                                                                                                                                                                                                        |
| Конфиг      | переменные окружения (`github.com/caarlos0/env/v11`)                                                                  | одинаково для всех бинарников                                                                                                                                                                          |
| Логи        | `log/slog` (JSON)                                                                                                     | stdlib                                                                                                                                                                                                 |
| Фронт       | **React 19** + TypeScript + Vite, **Ant Design 6** (ru_RU, `@ant-design/icons` 6), TanStack Query v5, React Router v7 | плотные таблицы, фильтры, формы документов «из коробки»; адаптив для телефона. antd 6 требует React ≥ 18, патч для React 19 больше не нужен                                                            |
| Графики     | ECharts (`echarts-for-react`)                                                                                         | дашборд, динамика продаж                                                                                                                                                                               |
| БД          | **PostgreSQL 18**                                                                                                     | текущая стабильная ветка; 19 — после первых минорных релизов. `numeric` для денег, `jsonb` для сырых ответов, `UNIQUE NULLS NOT DISTINCT`, отложенные (`DEFERRABLE`) внешние ключи                     |
| Прокси      | Caddy 2                                                                                                               | автоматический TLS                                                                                                                                                                                     |

## 3.4. Структура репозитория

Раскладка пакетов, файлы внутри домена и правила зависимостей между пакетами (проверяются `depguard`) описаны в одном месте — [`CLAUDE.md`, раздел «Структура репозитория»](../../CLAUDE.md). Здесь они не повторяются: меняется структура — правится `CLAUDE.md`.

## 3.5. Бинарники, миграции и фоновые задания

| Бинарник  | Запуск                                                                                      | Что делает                                                                 | Чего не делает                                                        |
| --------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `migrate` | разово, перед остальными (`depends_on: service_completed_successfully`); вручную для отката | `up` / `down N` / `goto V` / `version` / `force V` по встроенным миграциям | не запускается из `api` и `worker`                                    |
| `api`     | постоянно                                                                                   | HTTP API, SPA, прайс-лист, ручной запуск заданий через POST                       | не мигрирует схему, не держит расписание                              |
| `worker`  | постоянно                                                                                   | расписание заданий (cron)                                                  | не отвечает на HTTP                                                   |
| `bot`     | постоянно                                                                                   | long polling, команды, рассылка `notifications`                            | не выполняет задания сам (вызывает сервисы или ставит запуск задания) |

**Проверка схемы при старте.** `api`, `worker` и `bot` сами не мигрируют. При старте они читают `schema_migrations` (`version`, `dirty`) и сравнивают с последней встроенной миграцией. Если версия не та или `dirty = true`, процесс завершается с понятной ошибкой. Новый код никогда не работает со старой схемой.

```go
// cmd/migrate/main.go
package main

import (
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"strconv"

	"github.com/golang-migrate/migrate/v4"
	_ "github.com/golang-migrate/migrate/v4/database/pgx/v5" // схема pgx5://
	"github.com/golang-migrate/migrate/v4/source/iofs"

	"example.com/kaspishop/migrations"
)

func main() {
	flag.Parse()
	src, err := iofs.New(migrations.FS, ".")
	if err != nil {
		fail(err)
	}
	// DATABASE_URL вида pgx5://user:pass@db:5432/shop?sslmode=disable
	m, err := migrate.NewWithSourceInstance("iofs", src, os.Getenv("DATABASE_URL"))
	if err != nil {
		fail(err)
	}
	defer m.Close()

	switch cmd := flag.Arg(0); cmd {
	case "up":
		err = m.Up()
	case "down": // down N — откат на N шагов; без N не разрешаем, чтобы не снести всё
		n, convErr := strconv.Atoi(flag.Arg(1))
		if convErr != nil || n <= 0 {
			fail(fmt.Errorf("usage: migrate down N"))
		}
		err = m.Steps(-n)
	case "goto":
		v, _ := strconv.ParseUint(flag.Arg(1), 10, 64)
		err = m.Migrate(uint(v))
	case "force": // снять dirty после ручного исправления
		v, _ := strconv.Atoi(flag.Arg(1))
		err = m.Force(v)
	case "version":
		v, dirty, verr := m.Version()
		fmt.Printf("version=%d dirty=%v err=%v\n", v, dirty, verr)
		return
	default:
		fail(fmt.Errorf("unknown command %q: up | down N | goto V | force V | version", cmd))
	}
	if err != nil && !errors.Is(err, migrate.ErrNoChange) {
		fail(err)
	}
	slog.Info("migrate done", "cmd", flag.Arg(0))
}

func fail(err error) { slog.Error("migrate", "err", err); os.Exit(1) }
```

```yaml
# docker-compose.yml (фрагмент)
services:
  db:
    image: postgres:18
    healthcheck: { test: ['CMD-SHELL', 'pg_isready -U shop'], interval: 5s }
  migrate:
    image: kaspishop:${TAG}
    command: ['/app/migrate', 'up']
    depends_on: { db: { condition: service_healthy } }
    restart: 'no'
  api:
    image: kaspishop:${TAG}
    command: ['/app/api']
    depends_on: { migrate: { condition: service_completed_successfully } }
  worker:
    image: kaspishop:${TAG}
    command: ['/app/worker']
    depends_on: { migrate: { condition: service_completed_successfully } }
  bot:
    image: kaspishop:${TAG}
    command: ['/app/bot']
    depends_on: { migrate: { condition: service_completed_successfully } }
```

**Фоновые задания: один код, два способа запуска.** Задание — функция в реестре `jobs.Registry`. Запустить её можно:

1. **Бинарником `worker`** по расписанию (cron-выражения в коде, таблица в [разделе 5](05-jobs.md)). Основной способ.
2. **POST-запросом** `POST /api/v1/jobs/{name}/run` к `api`: кнопка в админке (сессия, роль admin/manager), команда бота или внешний планировщик (systemd timer / cron + `curl` с заголовком `X-Job-Token`, токен из env). Ответ `202 Accepted` + `run_id`, задание выполняется в горутине `api`, статус — `GET /api/v1/jobs/runs/{id}`. Если задание уже идёт (в `worker` или в другом запросе), ответ `409 Conflict`.

**Задания и организации.** Задания, которые работают с Kaspi (J1, J2, J6, J8, J15, J18), и задания пересчёта обходят активные организации по очереди. У каждой организации свой Kaspi-клиент со своим токеном. Ошибка в одной организации пишется в `job_runs.stats` и алертом, но остальные организации обрабатываются дальше. Ручной запуск принимает необязательный `?org_id=` — тогда задание выполняется только для неё.

Можно жить и без `worker`: все задания дёргаются внешним cron через POST. Но расписание тогда хранится вне репозитория, поэтому `worker` удобнее, а POST остаётся для ручных и внеочередных запусков (`/pricesync`, «Синхронизировать заказы сейчас», «Пересчитать себестоимость»).

```go
// internal/jobs/runner.go — общий для worker и api
type Func func(ctx context.Context) (stats map[string]any, err error)

type Registry struct {
	pool *pgxpool.Pool
	jobs map[string]Func
}

func (r *Registry) Register(name string, f Func) { r.jobs[name] = f }

var ErrBusy = errors.New("job is already running")

// Start синхронно берёт advisory lock и создаёт запись job_runs, затем выполняет задание в горутине.
// Возвращает run_id сразу и канал с результатом. Lock держится на соединении до конца задания.
func (r *Registry) Start(ctx context.Context, name string) (runID int64, done <-chan error, err error) {
	f, ok := r.jobs[name]
	if !ok {
		return 0, nil, fmt.Errorf("unknown job %q", name)
	}
	conn, err := r.pool.Acquire(ctx)
	if err != nil {
		return 0, nil, err
	}
	var locked bool
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(hashtext($1))`, name).Scan(&locked); err != nil {
		conn.Release()
		return 0, nil, err
	}
	if !locked {
		conn.Release()
		return 0, nil, ErrBusy
	}
	if err := conn.QueryRow(ctx,
		`INSERT INTO job_runs (job, status) VALUES ($1, 'running') RETURNING id`, name).Scan(&runID); err != nil {
		_, _ = conn.Exec(ctx, `SELECT pg_advisory_unlock(hashtext($1))`, name)
		conn.Release()
		return 0, nil, err
	}

	ch := make(chan error, 1)
	go func() {
		defer conn.Release()
		bg := context.WithoutCancel(ctx) // финализация даже при отмене задания
		defer conn.Exec(bg, `SELECT pg_advisory_unlock(hashtext($1))`, name)

		stats, jobErr := f(ctx)
		status, errText := "ok", ""
		if jobErr != nil {
			status, errText = "error", jobErr.Error()
		}
		_, _ = conn.Exec(bg,
			`UPDATE job_runs SET finished_at = now(), status = $2, stats = $3, error = NULLIF($4, '') WHERE id = $1`,
			runID, status, stats, errText)
		ch <- jobErr
	}()
	return runID, ch, nil
}

// Run — для worker: запустить и дождаться
func (r *Registry) Run(ctx context.Context, name string) error {
	_, done, err := r.Start(ctx, name)
	if errors.Is(err, ErrBusy) {
		return nil // предыдущий запуск ещё идёт — пропускаем тик
	}
	if err != nil {
		return err
	}
	return <-done
}
```

```go
// cmd/worker/main.go — расписание
loc, _ := time.LoadLocation("Asia/Qyzylorda")
c := cron.New(cron.WithLocation(loc))
for _, j := range []struct{ spec, name string }{
	{"*/3 * * * *", "orders_sync_active"},   // J1
	{"*/30 * * * *", "orders_sync_archive"}, // J2
	{"*/5 * * * *", "cost_recalc_dirty"},    // J4
	{"30 2 * * *", "cost_recalc_full"},      // J5
	{"0 3 * * *", "competitor_scan"},        // J8
	{"5 0 * * *", "stock_daily_snapshot"},   // J9
	// ...
} {
	name := j.name
	c.AddFunc(j.spec, func() {
		if err := registry.Run(ctx, name); err != nil {
			slog.Error("job failed", "job", name, "err", err) // job_runs и алерт уже записаны
		}
	})
}
c.Start()
<-ctx.Done() // SIGTERM → дождаться текущих заданий
<-c.Stop().Done()
```

```go
// cmd/api — ручной запуск: 202 + run_id, задание в фоне
r.With(auth.RoleOrJobToken("admin", "manager")).Post("/api/v1/jobs/{name}/run",
	func(w http.ResponseWriter, req *http.Request) {
		// appCtx — контекст процесса, а не запроса: задание переживает закрытие соединения,
		// но корректно останавливается при SIGTERM
		runID, _, err := registry.Start(appCtx, chi.URLParam(req, "name"))
		switch {
		case errors.Is(err, jobs.ErrBusy):
			http.Error(w, "already running", http.StatusConflict)
		case err != nil:
			http.Error(w, err.Error(), http.StatusBadRequest)
		default:
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]int64{"run_id": runID})
		}
	})
```

## 3.6. Доступ к данным: squirrel + pgx

Соглашения (squirrel для динамики, SQL-константы `qXxx` для тяжёлых запросов, `pgx.RowToStructByName`, одна транзакция на проведение) — в [`CLAUDE.md`, раздел «Доступ к БД»](../../CLAUDE.md). Ниже — как это выглядит в коде.

```go
// internal/platform/db/db.go — общий для всех доменов
type Querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

var psql = sq.StatementBuilder.PlaceholderFormat(sq.Dollar)

func InTx(ctx context.Context, pool *pgxpool.Pool, fn func(tx pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, pool, fn) // commit при nil, rollback при ошибке
}

// internal/orders/store.go — репозиторий домена: пул или транзакция, список заказов с фильтрами
type Store struct{ q db.Querier }

func New(q db.Querier) *Store { return &Store{q: q} }

type OrderFilter struct {
	OrgID      int64      // обязателен: текущая организация запроса
	Statuses   []string
	From, To   *time.Time // по created_at_kaspi
	Search     string     // номер заказа или имя покупателя
	Unmatched  bool       // есть позиции без варианта
	Limit      uint64
	Offset     uint64
}

type OrderRow struct {
	ID          int64           `db:"id"`
	Code        string          `db:"code"`
	Status      string          `db:"status"`
	CreatedAt   time.Time       `db:"created_at_kaspi"`
	CompletedAt *time.Time      `db:"completed_at"`
	TotalPrice  decimal.Decimal `db:"total_price"`
	Customer    *string         `db:"customer_name"`
	City        *string         `db:"city"`
}

func (s *Store) ListOrders(ctx context.Context, f OrderFilter) ([]OrderRow, error) {
	b := psql.Select("o.id", "o.code", "o.status", "o.created_at_kaspi", "o.completed_at",
		"o.total_price", "o.customer_name", "o.city").
		From("kaspi_orders o").
		Where(sq.Eq{"o.org_id": f.OrgID}).
		OrderBy("o.created_at_kaspi DESC").
		Limit(f.Limit).Offset(f.Offset)

	if len(f.Statuses) > 0 {
		b = b.Where(sq.Eq{"o.status": f.Statuses}) // → o.status = ANY($1)
	}
	if f.From != nil {
		b = b.Where(sq.GtOrEq{"o.created_at_kaspi": *f.From})
	}
	if f.To != nil {
		b = b.Where(sq.Lt{"o.created_at_kaspi": *f.To})
	}
	if f.Search != "" {
		b = b.Where(sq.Or{
			sq.Eq{"o.code": f.Search},
			sq.ILike{"o.customer_name": "%" + f.Search + "%"},
		})
	}
	if f.Unmatched {
		b = b.Where(`EXISTS (SELECT 1 FROM kaspi_order_lines l WHERE l.order_id = o.id AND l.variant_id IS NULL)`)
	}

	sqlStr, args, err := b.ToSql()
	if err != nil {
		return nil, err
	}
	rows, err := s.q.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByName[OrderRow])
}

// фиксированный тяжёлый запрос — константой ($1 = org_id)
const qAvailable = `
SELECT v.id AS variant_id, w.kaspi_store_id,
       COALESCE(s.qty,0) - COALESCE(r.qty,0) AS available
FROM variant_offers vo
JOIN variants v    ON v.id = vo.variant_id
JOIN warehouses w  ON w.org_id = vo.org_id
LEFT JOIN (SELECT variant_id, warehouse_id, SUM(qty) qty FROM stock_moves   WHERE org_id = $1 GROUP BY 1,2) s
       ON s.variant_id = v.id AND s.warehouse_id = w.id
LEFT JOIN (SELECT variant_id, warehouse_id, SUM(qty) qty FROM reserve_moves WHERE org_id = $1 GROUP BY 1,2) r
       ON r.variant_id = v.id AND r.warehouse_id = w.id
WHERE vo.org_id = $1 AND vo.on_kaspi AND NOT v.is_archived AND w.kaspi_store_id IS NOT NULL`
```

В примерах кода ниже `store.New(tx)` — репозиторий домена, привязанный к транзакции проведения, `db.InTx` — транзакция из `platform/db`.
