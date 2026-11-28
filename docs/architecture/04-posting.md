[← Оглавление](README.md)

# 4. Проведение и учётные механизмы

## 4.0. Реестр документов и статус проведения

**Где хранится статус.** Только в `documents.status` (+ `posted_at`). В таблицах видов статуса нет, поэтому рассинхронизации «шапка проведена, а расширение нет» быть не может. У заказа Kaspi два разных статуса: статус проведения в `documents.status` и статус Kaspi в `kaspi_orders.status`.

| `documents.status` | Смысл                                             | Движения в регистрах                                                                  |
| ------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `draft`            | записан, не проведён                              | нет — гарантирует FK                                                                  |
| `posted`           | проведён                                          | есть (их может не быть у инвентаризации без расхождений и у отменённого заказа Kaspi) |
| `cancelled`        | помечен на удаление (как «Пометка удаления» в 1С) | нет — гарантирует FK                                                                  |

| Действие                      | Переход                       | Что происходит (одна транзакция)                                                                                                                                |
| ----------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Провести / перепровести       | `draft`, `posted` → `posted`  | `SELECT … FOR UPDATE` строки `documents`; удалить движения документа из всех регистров; записать новые; `posted_at = now()`; пометить себестоимость к пересчёту |
| Отменить проведение           | `posted` → `draft`            | удалить движения; `posted_at = NULL`; пометить себестоимость к пересчёту                                                                                        |
| Пометить на удаление          | `draft` → `cancelled`         | проведённый документ сначала распроводится                                                                                                                      |
| Снять пометку                 | `cancelled` → `draft`         | —                                                                                                                                                               |
| Изменить проведённый документ | `posted` → `posted`           | сохранить шапку и строки + перепровести в той же транзакции                                                                                                     |
| Удалить физически (admin)     | `draft`, `cancelled` → удалён | каскадом расширение и строки                                                                                                                                    |

**Системные документы:**

- **Заказ Kaspi** создаётся при первой синхронизации (или из отчёта, J3) сразу со статусом `posted` и дальше только перепроводится по своему статусу Kaspi ([раздел 4.1](04-posting.md)). Отменённый заказ остаётся `posted`, но без движений. В интерфейсе для заказа есть только «Перепровести».
- **Загрузка выписки** (`bank_import`) проводится после автоматического разнесения строк. Ручное разнесение строки или исправление правила — это перепроведение загрузки. Отмена проведения нужна для повторной загрузки периода.
- **Установка цен** с источниками `kaspi_*` создаётся системой сразу проведённой.

**Что гарантирует база (FK `REG_DOC`, проверка на коммите):**

- движение черновика или помеченного на удаление документа записать нельзя: пары `(doc_id, 'posted')` в `documents` нет;
- перевести документ из `posted`, не удалив все его движения, нельзя: коммит падает с ошибкой `update or delete on table "documents" violates foreign key constraint … on table "stock_moves"`, вся транзакция откатывается. Если в коде забыли очистить какой-то регистр, ошибка проявится сразу, а не в отчётах;
- удалить документ с движениями нельзя по той же причине;
- движений со ссылкой на несуществующий документ быть не может;
- движение не может попасть в чужую организацию: `org_id` входит в FK на документ, а склад и счёт проверяются `ORG_WH` / `ORG_ACC`. Например, возврат организации IV со складом организации KS не проведётся;
- `DOC_EXT` не даёт расширению одного вида сослаться на документ другого вида.

**Чего FK не гарантирует:** что у проведённого документа есть движения. Это проверяет J11 (запрос ниже).

```go
// ledger/post.go — общее проведение и отмена проведения
type PostFunc func(ctx context.Context, tx pgx.Tx, docID int64) error // пишет движения своего вида

// регистры, которые чистятся при проведении/отмене; новый регистр — добавить сюда,
// иначе отмена проведения упадёт на FK
const qDeleteMovesByDoc = `
WITH s  AS (DELETE FROM stock_moves       WHERE doc_id = $1),
     r  AS (DELETE FROM reserve_moves     WHERE doc_id = $1),
     sm AS (DELETE FROM sales_moves       WHERE doc_id = $1),
     mm AS (DELETE FROM money_moves       WHERE doc_id = $1),
     ks AS (DELETE FROM kaspi_settlements WHERE doc_id = $1)
DELETE FROM prices WHERE doc_id = $1`

var ErrMarkedForDeletion = errors.New("документ помечен на удаление")

func (p *Poster) Post(ctx context.Context, docID int64) error {
	return db.InTx(ctx, p.pool, func(tx pgx.Tx) error {
		q := store.New(tx)
		d, err := q.LockDocument(ctx, docID) // SELECT doc_type, status FROM documents WHERE id = $1 FOR UPDATE
		if err != nil {
			return err
		}
		if d.Status == "cancelled" {
			return ErrMarkedForDeletion
		}
		post, ok := p.byType[d.DocType] // receipt → postReceipt, kaspi_order → postKaspiOrder, ...
		if !ok {
			return fmt.Errorf("нет проведения для вида %q", d.DocType)
		}
		if err := q.MarkCostDirtyByDoc(ctx, docID); err != nil { // старые движения: пересчёт с их даты
			return err
		}
		if _, err := tx.Exec(ctx, qDeleteMovesByDoc, docID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE documents
			SET status = 'posted', posted_at = now(), updated_at = now() WHERE id = $1`, docID); err != nil {
			return err
		}
		if err := post(ctx, tx, docID); err != nil {
			return err
		}
		return q.MarkCostDirtyByDoc(ctx, docID) // новые движения
	}) // отложенный FK регистров проверяется здесь, на коммите
}

func (p *Poster) Unpost(ctx context.Context, docID int64) error {
	return db.InTx(ctx, p.pool, func(tx pgx.Tx) error {
		q := store.New(tx)
		if _, err := q.LockDocument(ctx, docID); err != nil {
			return err
		}
		if err := q.MarkCostDirtyByDoc(ctx, docID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, qDeleteMovesByDoc, docID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE documents
			SET status = 'draft', posted_at = NULL, updated_at = now() WHERE id = $1`, docID)
		return err // если остались движения в каком-то регистре — коммит упадёт на FK
	})
}
```

`MarkCostDirtyByDoc` пишет в `cost_dirty` (организация, вариант, `from_at`) варианты и минимальную дату движений документа из `stock_moves` (`ON CONFLICT … SET from_at = LEAST(…)`). По этой метке J4 пересчитывает себестоимость.

```sql
-- J11: проведённые документы, у которых должны быть движения склада, но их нет
SELECT d.id, d.doc_type, d.number
FROM documents d
WHERE d.status = 'posted'
  AND d.doc_type IN ('receipt','write_off','transfer','kaspi_return')
  AND NOT EXISTS (SELECT 1 FROM stock_moves m WHERE m.doc_id = d.id)
UNION ALL
SELECT d.id, d.doc_type, d.number               -- инвентаризация с расхождениями, но без движений
FROM documents d
WHERE d.status = 'posted' AND d.doc_type = 'stocktake'
  AND EXISTS (SELECT 1 FROM stocktake_lines l WHERE l.stocktake_id = d.id AND l.qty_fact <> l.qty_book)
  AND NOT EXISTS (SELECT 1 FROM stock_moves m WHERE m.doc_id = d.id);
```

## 4.1. Как проводится заказ Kaspi (по состоянию)

| Статус Kaspi                                             | `reserve_moves`                                           | `stock_moves`                  | `sales_moves`   | `kaspi_settlements`                                                        | `order_line_charges`                                            |
| -------------------------------------------------------- | --------------------------------------------------------- | ------------------------------ | --------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `APPROVED_BY_BANK`, `ACCEPTED_BY_MERCHANT`, `CANCELLING` | +qty по строке (`is_preorder`, если в наличии не хватает) | —                              | —               | —                                                                          | оценка комиссии и процессинга по `kaspi_commission_rate_latest` |
| `COMPLETED`                                              | —                                                         | `sale −qty` на `completed_at`  | +qty, +revenue  | `sale +total_price`, `delivery_income +delivery_cost` (если доставка своя) | оценка → заменяется фактом из отчёта                            |
| `KASPI_DELIVERY_RETURN_REQUESTED`, `RETURNED`            | —                                                         | как `COMPLETED` (продажа была) | как `COMPLETED` | как `COMPLETED`                                                            | как `COMPLETED`                                                 |
| `CANCELLED`                                              | —                                                         | —                              | —               | —                                                                          | удаляются                                                       |

Возврат товара на склад оформляется **отдельным документом** `kaspi_returns`. Он создаётся черновиком автоматически при переходе в `RETURNED`, пользователь указывает склад (основной или брак) и проводит.

Синхронизация вызывает общее `Poster.Post(ctx, order.ID)` ([раздел 4.0](04-posting.md)): блокировка, очистка движений и статус `posted` делаются там, а функция вида пишет только движения.

```go
// orders/posting.go — движения заказа по текущему статусу Kaspi
// (вызывается из Poster.Post: движения уже очищены, documents.status = 'posted'; o.ID = documents.id)
func (p *Poster) postKaspiOrder(ctx context.Context, tx pgx.Tx, docID int64) error {
	o, lines, err := store.New(tx).KaspiOrderWithLines(ctx, docID)
	if err != nil {
		return err
	}
	switch o.Status {
	case "APPROVED_BY_BANK", "ACCEPTED_BY_MERCHANT", "CANCELLING":
		for _, l := range lines {
			avail, err := p.available(ctx, tx, l.VariantID, o.WarehouseID, o.ID)
			if err != nil {
				return err
			}
			if err := p.reserve(ctx, tx, o, l, l.Qty > avail /*isPreorder*/); err != nil {
				return err
			}
		}
		return p.estimateCharges(ctx, tx, o, lines)
	case "COMPLETED", "KASPI_DELIVERY_RETURN_REQUESTED", "RETURNED":
		for _, l := range lines {
			if err := p.sale(ctx, tx, o, l); err != nil { // stock −qty, sales +qty/revenue
				return err
			}
		}
		return p.settle(ctx, tx, o) // Kaspi должен нам brutto
	case "CANCELLED":
		return store.New(tx).DeleteEstimatedCharges(ctx, o.ID)
	}
	return nil
}
```

Позиция с несопоставленным SKU (`variant_id IS NULL`) не проводится. Заказ получает флаг «требует сопоставления», а в `notifications` уходит алерт. Тихо пропускать такую позицию нельзя.

## 4.2. Доступный остаток (он же `stockCount` в прайс-листе)

```sql
-- в наличии − резерв, по складам Kaspi одной организации ($1 = org_id)
SELECT vo.sku, w.kaspi_store_id,
       COALESCE(s.qty,0) - COALESCE(r.qty,0) AS available
FROM variant_offers vo
JOIN variants v   ON v.id = vo.variant_id
JOIN warehouses w ON w.org_id = vo.org_id
LEFT JOIN (SELECT variant_id, warehouse_id, SUM(qty) qty FROM stock_moves   WHERE org_id = $1 GROUP BY 1,2) s
       ON s.variant_id = v.id AND s.warehouse_id = w.id
LEFT JOIN (SELECT variant_id, warehouse_id, SUM(qty) qty FROM reserve_moves WHERE org_id = $1 GROUP BY 1,2) r
       ON r.variant_id = v.id AND r.warehouse_id = w.id
WHERE vo.org_id = $1 AND vo.on_kaspi AND NOT v.is_archived AND w.kaspi_store_id IS NOT NULL;
```

Остаток одной организации в прайс-лист другой не попадает: прайс-лист строится по складам и офферам своей организации.

При ~60 тыс. движений в год агрегат считается за миллисекунды. Таблица текущих остатков (`stock_balance`) понадобится только при заметной нагрузке.

## 4.3. Себестоимость: варианты

| Вариант                                             | Как работает                                                                                                                                                                 | Плюсы                                                                      | Минусы                                         | Сложность    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------- | ------------ |
| **A. Скользящая средняя с пересчётом** (рекомендую) | средняя по варианту по всем складам **одной организации** (у разных юрлиц себестоимость своя); при каждом проведении задним числом вариант пересчитывается от даты документа | точная прибыль сразу после продажи; задним числом корректно; понятна по 1С | нужен пересчёт (≈60 строк Go)                  | низкая       |
| B. Средняя за месяц                                 | продажи пишутся без суммы; при закрытии месяца средняя = (остаток на начало + поступления) / кол-во                                                                          | устойчива к задним датам, совсем простая                                   | прибыль текущего месяца — оценка до закрытия   | очень низкая |
| C. FIFO по партиям                                  | партия = строка поступления; продажа списывает самые старые                                                                                                                  | точнее при сильном росте закупочных цен                                    | таблица партий, сложные возвраты и пересортица | средняя      |
| D. Плановая цена                                    | себестоимость = последняя закупочная цена варианта                                                                                                                           | ноль кода                                                                  | неточно, нет суммы остатка                     | минимальная  |

**Рекомендация — A.** Обувь закупается партиями по близким ценам, поэтому FIFO почти не даст выигрыша в точности. При 10 000 заказов пересчёт одного варианта занимает доли миллисекунды, а полный ночной — секунды.

Правила варианта A:

- **поступление** (`receipt`): `cost_amount = receipt_lines.cost_amount` (цена + доля доп. расходов);
- **продажа, списание, недостача** (`sale`, `write_off`, `adjust−`): `cost = round(avg × qty, 2)`, где `avg = Σcost / Σqty` на момент движения;
- **возврат** (`return`): по себестоимости исходной продажи этой позиции заказа, а не по текущей средней;
- **перемещение**: средняя общая по складам, поэтому `transfer_out/in` переносят ту же сумму;
- **отрицательный остаток** (продали раньше, чем провели поступление): берётся последняя известная средняя или PURCHASE_PLAN, после проведения поступления задним числом пересчёт всё исправит.

```go
// ledger/cost.go — пересчёт скользящей средней варианта в организации начиная с from
func (p *Poster) RecalcCost(ctx context.Context, tx pgx.Tx, orgID, variantID int64, from time.Time) error {
	q := store.New(tx)
	st, err := q.CostStateBefore(ctx, orgID, variantID, from) // Σqty, Σcost по движениям организации < from
	if err != nil {
		return err
	}
	qty, amt := decimal.NewFromInt(st.Qty), st.Cost
	avg := func() decimal.Decimal {
		if qty.IsPositive() {
			return amt.Div(qty)
		}
		return st.LastAvg // fallback: последняя известная средняя
	}
	moves, err := q.MovesFrom(ctx, orgID, variantID, from) // WHERE org_id AND variant_id ORDER BY occurred_at, id
	if err != nil {
		return err
	}
	for _, m := range moves {
		var cost decimal.Decimal
		switch m.Kind {
		case "receipt", "transfer_in", "transfer_out":
			cost = m.CostAmount // задано документом; перемещение даёт пару ±, сумма нетто 0
		case "return":
			cost, err = q.OriginalSaleCost(ctx, m.LineID) // себестоимость исходной продажи
			if err != nil {
				return err
			}
		case "adjust":
			if m.Qty > 0 {
				cost = avg().Mul(decimal.NewFromInt(int64(m.Qty))).Round(2)
				break
			}
			fallthrough
		default: // sale, write_off, adjust−
			cost = avg().Mul(decimal.NewFromInt(int64(m.Qty))).Round(2) // qty < 0 → cost < 0
		}
		if !cost.Equal(m.CostAmount) {
			if err := q.SetMoveCost(ctx, m.ID, cost); err != nil { // + sales_moves / *_lines.cost_amount
				return err
			}
		}
		qty = qty.Add(decimal.NewFromInt(int64(m.Qty)))
		amt = amt.Add(cost)
	}
	return nil
}
```

## 4.4. Деньги и сверка с Kaspi

Схема проверена на выписке за 20.11–27.11.2026: Kaspi проводит продажи дня тремя документами около 23:28. Это брутто-поступление от АО «Kaspi Bank» и два списания: комиссия ТОО «Kaspi Магазин» и процессинг ТОО «Kaspi Pay». Связь со строками отчёта «Продажи» — по номерам документов.

```
Выдача заказа (COMPLETED) ──► kaspi_settlements +brutto (Kaspi должен нам)
                              order_line_charges: оценка комиссии/процессинга по ставке категории

Загрузка отчёта «Продажи» ──► kaspi_report_rows (upsert, строки «Покупка» и «Возврат»)
                              order_line_charges: оценка → факт (source='report'), по строкам заказа;
                                 amount = −Σ(сумм файла) по покупке И возврату → комиссия возврата уменьшает расход
                              ставка категории обновляется сама (представление kaspi_commission_rate_latest)
                              строка «Возврат» без проведённого kaspi_returns → черновик возврата + алерт

Возврат (документ kaspi_returns) ──► kaspi_settlements −refund (мы должны вернуть деньги)
                                     stock_moves +qty, sales_moves −qty/−revenue
                                     чек возврата формирует Kaspi Касса — в системе фискализации нет [факт]

Загрузка выписки (документ bank_import) ──► bank_lines → классификация → money_moves
                                            (единственный источник денег по Kaspi Pay)
   Шаг 1. doc_no найден в kaspi_report_rows — классификация по номеру документа (покупки и возвраты):
     = purchase_doc_no строк «Покупка»  → +sales_income;   kaspi_settlements −payout по этим заказам
     = purchase_doc_no строк «Возврат»  → −sales_refund;   kaspi_settlements +refund_paid по этим заказам
     = commission_doc_no               → ±commission;     сверка: Σ report.commission = amount
     = processing_doc_no               → ±processing;     сверка: Σ report.processing = amount
     = delivery_doc_no                 → −logistics (Kaspi Доставка)
   Шаг 2. не найден — правила statement_rules (если отчёт за период ещё не загружен):
     КНП 190, Kaspi Bank      → sales_income (заказы закроются после загрузки отчёта)
     КНП 851, Kaspi Магазин   → commission;  КНП 851, Kaspi Pay → processing
     КНП 342, «на карту Kaspi Gold» → owner_withdrawal (личные нужды)
     КНП 342, «со своего Kaspi Gold» → owner_contribution
     КНП 010/089/012/122      → tax (ОПВ, ОПВР, СО, ОСМС)
     прочее                   → match_status='new' → разнести вручную
```

**Почему комиссия не уменьшает долг Kaspi:** Kaspi зачисляет брутто и списывает комиссию отдельным платёжным документом. Поэтому долг по заказу закрывается брутто-поступлением, а комиссия — это расход со счёта, который по отчёту разносится по заказам и позициям.

**Возвраты** устроены так же **[факт]**: в отчёте «Продажи» это строка с типом «Возврат» вместо «Покупка», в выписке — отдельный документ на сумму возврата и отдельный документ по комиссии. Чек возврата формирует Kaspi Касса. Поскольку суммы в `kaspi_report_rows` хранятся со знаком из файла, сверка «Σ строк отчёта по номеру документа = сумма строки выписки» одинаково работает для покупок и возвратов. Баланс `kaspi_settlements` по заказу с возвратом: `+sale − payout − refund + refund_paid = 0`.

**Распределение комиссии по позициям заказа.** Многопозиционный заказ в отчёте «Продажи» — **одна строка** на все товары (плюс строка «Доставка») **[факт]**. Поэтому:

1. В заказе одна товарная позиция → строка отчёта целиком на неё, `kaspi_report_rows.order_line_id` заполняется.
2. Позиций несколько → `order_line_id = NULL`, строка привязана только к заказу. Удержания распределяются по позициям **с весом «сумма × ставка категории»**, а не просто по сумме: позиции из категорий с разной ставкой получают свою долю. Остаток копеек — на позицию с наибольшим весом. В `order_line_charges` такие строки помечаются `source='report'` + признак `allocated`.
3. Ставка для веса берётся из `kaspi_commission_rate_latest`. Представление само использует только однопозиционные строки (там, где `order_line_id` заполнен), поэтому многопозиционные заказы ставки не искажают.
4. Частичный возврат многопозиционного заказа: строка «Возврат» распределяется только по позициям документа `kaspi_returns` тем же способом.

```go
// finance/allocate.go — распределение суммы удержания по позициям заказа
func Allocate(total decimal.Decimal, lines []LineWeight) []decimal.Decimal {
	// LineWeight{TotalPrice, Rate}: вес = сумма позиции × ставка её категории
	weights := make([]decimal.Decimal, len(lines))
	sum, maxIdx := decimal.Zero, 0
	for i, l := range lines {
		weights[i] = l.TotalPrice.Mul(l.Rate)
		sum = sum.Add(weights[i])
		if weights[i].GreaterThan(weights[maxIdx]) {
			maxIdx = i
		}
	}
	out := make([]decimal.Decimal, len(lines))
	if sum.IsZero() {
		out[maxIdx] = total
		return out
	}
	rest := total
	for i := range lines {
		out[i] = total.Mul(weights[i]).Div(sum).Round(2)
		rest = rest.Sub(out[i])
	}
	out[maxIdx] = out[maxIdx].Add(rest) // копейки округления — на самую «тяжёлую» позицию
	return out
}
```

**Расходы, введённые вручную на счёт Kaspi Pay** (например, личный вывод до загрузки выписки), сохраняются как `cash_ops`. При загрузке выписки строка с той же суммой и датой ±1 день связывается с документом (`bank_lines.cash_op_id`), и движение денег не задваивается.

## 4.5. Предзаказы

- **Входящие предзаказы** (`preOrder = true` в заказе или резерв больше наличия) резервируются с `is_preorder = true`. Отчёт «К закупке» показывает Σ таких резервов по вариантам. Проведённое поступление само превращает их в обычный резерв: `available` пересчитывается, флаг обновляется при следующей синхронизации.
- **Исходящие** — в прайс-листе организации для варианта с `variant_offers.preorder_days` и нулевым доступным остатком: `available="yes" preOrder="N"` (до 30 дней) **[факт: формат XML]**.

## 4.6. Режимы ведения цен: в системе или в кабинете

**Ограничение Kaspi.** Цена входит в строку оффера прайс-листа, режима «только остатки» в документации нет. Прайс-лист — полный снимок ассортимента: оффер без строки снимается с продажи. Значит, прайс-лист **всегда** несёт цену, и при каждом изменении файла Kaspi применяет цены из него. Цена, поменянная в кабинете, но не попавшая в прайс-лист, при следующем изменении файла (например, после заказа) откатится **[проверить тестом, см. [раздел 11](10-roadmap.md)]**.

Поэтому в каждый момент у цены один источник. Он задаётся полем `organizations.price_master` (у каждой организации свой режим), а в коде за ним стоит один интерфейс:

|                                                       | **A. `system`** (рекомендуется)                                   | **B. `kaspi_cabinet`**                                                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Где меняют цену KASPI                                 | админка / бот → документ «Установка цен»                          | кабинет Kaspi или приложение Kaspi Pay                                                                    |
| Откуда цена в системе                                 | `price_sets` (source `manual`, `competitor_suggestion`, `import`) | автоматические `price_sets`: `kaspi_storefront` (J18), `kaspi_order` (J1), `kaspi_catalog` (импорт Excel) |
| Цена в прайс-листе                                           | текущая KASPI из `current_prices`                                 | последняя **наблюдённая** цена кабинета из `current_prices` (эхо)                                         |
| Пересборка прайс-листа J6                                    | каждые 15 мин и после проведения цен/остатков                     | **только сразу после J18** (раз в час), чтобы в прайс-лист шла свежая наблюдённая цена                           |
| Ручная установка KASPI в админке                      | да                                                                | заблокирована (виды MIN, RRP, PURCHASE_PLAN — можно)                                                      |
| Риск отката                                           | нет: правка в кабинете не используется                            | окно между правкой в кабинете и ближайшим J18 (до ~60 мин)                                                |
| Кнопка «Цены из кабинета сейчас» / `/pricesync [SKU]` | не нужна                                                          | внеочередной J18 по всем или указанным SKU + пересборка прайс-листа                                              |
| Отчёт по конкурентам                                  | кнопка «Создать установку цен»                                    | кнопка «Скопировать список для кабинета» (SKU → рекомендованная цена, xlsx)                               |
| Зависимость от неофициального парсера                 | только для цен конкурентов                                        | для актуальности своих цен                                                                                |

Переход **B → A**: перед переключением запускается J18 по всем вариантам, после переключения правки в кабинете не нужны. Переход **A → B**: прайс-лист сразу начинает работать по наблюдённым ценам, поэтому перед переключением тоже нужен J18.

**Как в режиме B ловится изменение цены:**

1. **J18 `own_price_scan`** раз в час читает на витрине вашу строку (`is_me`) по каждому офферу с `variant_offers.kaspi_product_code`. Если цена отличается от `current_prices`, создаётся проведённый `price_set` с source `kaspi_storefront` и `valid_from = время наблюдения`, плюс уведомление «цена SH1023-BK-27: 24 990 → 22 990 (кабинет)».
2. **J1** при загрузке нового заказа сравнивает `basePrice` с текущей ценой. Если заказ создан позже последнего наблюдения и цена другая, создаётся `price_set` с source `kaspi_order` и `valid_from = creationDate`. Это бесплатный и надёжный сигнал, но только по проданным товарам.
3. **Импорт Excel-каталога** записывает цены всех офферов (`kaspi_catalog`). Это ручная полная синхронизация, например после массовой правки в кабинете.
4. **Детектор отката**: если J18 видит на витрине цену, которая равна одной из _прежних_ цен варианта, а не последней наблюдённой, бот получает алерт «Возможен откат цены прайс-листом — проверьте кабинет».

В режиме A те же наблюдения работают как **контроль**: если цена на витрине или `basePrice` заказа не совпадает с ценой прайс-листа дольше 2 часов, это алерт (прайс-лист не применился, скидка в кабинете, ручная правка).

```go
// pricing/master.go — один интерфейс, два режима
type PriceSource interface {
	// цена KASPI, которая пойдёт в прайс-лист
	FeedPrice(ctx context.Context, variantID int64) (decimal.Decimal, bool, error)
	// обработка наблюдённой цены (витрина / заказ / Excel)
	Observe(ctx context.Context, tx pgx.Tx, o Observation) error
	// можно ли вручную ставить вид цены KASPI в админке
	ManualKaspiAllowed() bool
}

type Observation struct {
	VariantID  int64
	Price      decimal.Decimal
	ObservedAt time.Time
	Source     string // kaspi_storefront | kaspi_order | kaspi_catalog
}

// режим B: наблюдение становится ценой
func (c *cabinetMaster) Observe(ctx context.Context, tx pgx.Tx, o Observation) error {
	cur, err := store.New(tx).CurrentKaspiPrice(ctx, o.VariantID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if err == nil && (cur.Price.Equal(o.Price) || !o.ObservedAt.After(cur.ValidFrom)) {
		return nil // без изменений или наблюдение старее текущей цены
	}
	if c.isRevert(ctx, tx, o) { // цена совпала с одной из прежних
		c.notify.Alert(ctx, "price_revert_suspected", o)
	}
	return c.prices.PostAuto(ctx, tx, o) // проведённый price_set + строка prices + уведомление
}

// режим A: наблюдение — только контроль
func (s *systemMaster) Observe(ctx context.Context, tx pgx.Tx, o Observation) error {
	cur, err := store.New(tx).CurrentKaspiPrice(ctx, o.VariantID)
	if err != nil || cur.Price.Equal(o.Price) {
		return err
	}
	return s.mismatches.Upsert(ctx, tx, o) // алерт, если расхождение держится > 2 ч
}
```

Для контроля расхождений в режиме A нужна небольшая таблица:

```sql
CREATE TABLE price_mismatches (                   -- витрина/заказ ≠ цена прайс-листа (режим A)
  org_id        bigint NOT NULL REFERENCES organizations,
  variant_id    bigint NOT NULL REFERENCES variants,
  feed_price    numeric(14,2) NOT NULL,
  seen_price    numeric(14,2) NOT NULL,
  source        text NOT NULL,                    -- kaspi_storefront | kaspi_order
  first_seen_at timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL,
  alerted_at    timestamptz,
  PRIMARY KEY (org_id, variant_id)
);                                                -- строка удаляется, когда цены совпали
```

### Скидка в прайс-листе: `oldprice` (вариант)

В XML прайс-листа у `price` и `cityprice` есть необязательный атрибут `oldprice` — цена до скидки ([справочник API, 7](../kaspi_api/README.md#7-xml-прайс-лист-не-api-но-тоже-интеграция)). Другой продавец так показывает скидку: `<price oldprice="64500">32300</price>` **[факт: чужой XML]**. Продажная цена остаётся в `price`, `oldprice` — только витрина.

Как это можно сделать в системе **[предложение]**:

- **Вид цены `KASPI_OLD`** («цена до скидки») в `price_types`, рядом с `KASPI`. Задаётся тем же документом «Установка цен»: в форме появляется колонка «Цена до скидки» и расчёт процента скидки.
- **J6** пишет `oldprice`, только если у варианта есть действующая `KASPI_OLD` и она **больше** `KASPI`. Иначе атрибута нет. Скидка заканчивается документом, который снимает `KASPI_OLD` или задаёт её не выше `KASPI`.
- **Учёт не меняется.** Выручка, маржа и комиссия считаются от фактической цены продажи (`basePrice` заказа и отчёт «Продажи»), `oldprice` в проведение не попадает. В отчётах можно показать «скидку от цены до скидки» как справочную колонку.
- **Режим `kaspi_cabinet`:** если скидку задали в кабинете, а в прайс-листе `oldprice` нет, неизвестно, сохранит ли Kaspi её при следующем чтении файла. Видит ли J18 на витрине цену со скидкой — уже открытый вопрос (раздел 11, п. 10). Пока скидку через `oldprice` разумно вести только в режиме `system` **[проверить]**.

Что проверить до реализации: как `oldprice` выглядит на витрине; отклоняет ли Kaspi строку, где `oldprice` не больше `price`; есть ли правила маркетплейса против завышенной «старой» цены.
