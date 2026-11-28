[← Оглавление](README.md)

# 2. База данных: DDL таблиц (2.3–2.9)

## 2.3. Система и доступ

```sql
CREATE TABLE users (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  login         text NOT NULL UNIQUE,
  password_hash text NOT NULL,                   -- argon2id: $argon2id$v=19$m=65536,t=3,p=2$...
  full_name     text NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin','manager','viewer')),
  tg_chat_id    bigint UNIQUE,                   -- привязанный чат Telegram
  current_org_id bigint REFERENCES organizations, -- последняя выбранная организация (админка и бот)
  is_active     boolean NOT NULL DEFAULT true,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until  timestamptz,                     -- блокировка после 5 неудачных входов
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

CREATE TABLE user_organizations (                -- к каким организациям есть доступ (кроме admin)
  user_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  org_id  bigint NOT NULL REFERENCES organizations,
  PRIMARY KEY (user_id, org_id)
);                                               -- admin видит все организации без строк здесь

CREATE TABLE sessions (
  token_hash  bytea PRIMARY KEY,                 -- sha256 от случайного токена из cookie
  user_id     bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,              -- скользящий срок 30 дней
  ip          inet,
  user_agent  text
);

CREATE TABLE tg_link_codes (                     -- одноразовый код привязки бота
  code       text PRIMARY KEY,                   -- 6 цифр, живёт 10 минут
  user_id    bigint NOT NULL REFERENCES users,
  expires_at timestamptz NOT NULL
);

CREATE TABLE settings (                          -- реквизиты и токен Kaspi — в organizations, здесь остальное
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id     bigint REFERENCES organizations,    -- NULL = общая настройка (значение по умолчанию)
  key        text NOT NULL,                      -- price_watch_*, alert_thresholds, feed_safety_stock,
  value      jsonb NOT NULL,                     -- commission_default: {"rate_net":0.11,"processing_rate":0.0095,"vat_rate":0.16}
  is_secret  boolean NOT NULL DEFAULT false,     -- секреты шифруются AES-GCM ключом из env
  UNIQUE NULLS NOT DISTINCT (org_id, key)
);
-- чтение: сначала строка организации, иначе общая
-- SELECT value FROM settings WHERE key = $2 AND (org_id = $1 OR org_id IS NULL)
-- ORDER BY org_id NULLS LAST LIMIT 1

CREATE TABLE audit_log (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  org_id     bigint REFERENCES organizations,    -- NULL = общие действия (вход, справочники)
  user_id    bigint REFERENCES users,            -- NULL = система/задание
  action     text NOT NULL,                      -- post | unpost | mark_deleted | update | delete | login | kaspi_accept...
  entity     text NOT NULL,                      -- documents, kaspi_orders, prices...
  entity_id  bigint,
  diff       jsonb
);

CREATE TABLE job_runs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job         text NOT NULL,                     -- orders_sync_active, cost_recalc...
  org_id      bigint REFERENCES organizations,   -- NULL = по всем организациям
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status      text NOT NULL,                     -- running | ok | error | skipped
  stats       jsonb,                             -- {"IV":{"fetched":12,"new":3},"KS":{"error":"401"}}
  error       text
);

CREATE TABLE notifications (                     -- исходящая очередь для бота (outbox)
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind       text NOT NULL,                      -- new_order | unmatched_sku | low_stock | ...
  org_id     bigint REFERENCES organizations,    -- в сообщении бота — короткий код организации
  user_id    bigint REFERENCES users,            -- NULL = всем admin/manager с доступом к org_id
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz,
  attempts   int NOT NULL DEFAULT 0
);
```

## 2.4. Справочники

**Модель и вариант** (как Номенклатура + Характеристика в 1С). Вариант (`variants`) — это то, что лежит на полке, имеет свой остаток и продаётся: модель × цвет × размер. На Kaspi ему соответствует **один SKU = один оффер** со своей ценой и остатком (и, скорее всего, своим кодом карточки). Модель (`products`) хранит общее для всех размеров: название, бренд, группу, артикул производителя, признак объединения в одну карточку на витрине, и даёт отчёты «по модели». Для товара без размеров (ручка) модель и единственный вариант создаются одной формой, разделение в интерфейсе не видно.

**Алиасы SKU** (`variant_sku_aliases`) нужны только при **смене** SKU. Если товар добавлен в кабинете вручную, Kaspi сам присваивает артикул вида `106188867_856951571`. После переименования в свой (`PEN555A-BL`) старые заказы, строки отчёта «Продажи» и возвраты по ним по-прежнему приходят со старым `offer.code`. Алиас связывает старый код с тем же вариантом, иначе такие позиции попадут в «Несопоставленное». Если SKU не меняются, таблица остаётся пустой. Автоартикулы у каждого магазина свои, поэтому алиас привязан к организации.

**Вариант и организации.** По Kaspi Гиду SKU — это **артикул товара в системе продавца**: при добавлении товара Kaspi присваивает его сам, продавец может заменить его своим. Карточка товара (фото, описание, код `106188867`) общая для всех продавцов. А SKU, привязка к карточке, цена и остатки — это **оффер конкретного магазина**. Поэтому:

- `variants` — общая учётная единица (модель × цвет × размер) со своим внутренним артикулом `article`;
- `variant_offers` — оффер варианта в магазине организации: **свой SKU** (уникален в организации) и **свой код привязанной карточки**. Привязку к карточке делает каждый продавец сам, и её можно сделать неверно;
- при создании оффера SKU по умолчанию берётся из `variants.article`. Если артикулы совпадают во всех магазинах, это удобно, но не обязательно;
- нет строки в `variant_offers` — вариант в прайс-лист этой организации не попадает.

Kaspi Гид разрешает в артикуле цифры, латиницу, `_` и `-`, до 20 знаков. Дробь `/` Excel-шаблон принял в нашей проверке, но в Гиде она не указана, поэтому в новых SKU её лучше не использовать.

```sql
CREATE TABLE warehouses (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id         bigint NOT NULL REFERENCES organizations,
  name           text NOT NULL,
  kind           text NOT NULL DEFAULT 'main' CHECK (kind IN ('main','defect')),
  kaspi_store_id text,                           -- 'PP1' (pickupPointId = '8188001_PP1' → 'PP1'); NULL у склада брака
  is_active      boolean NOT NULL DEFAULT true,
  UNIQUE (org_id, kaspi_store_id),               -- PP1 есть у каждого магазина Kaspi
  UNIQUE (id, org_id)                            -- цель ORG_WH
);

CREATE TABLE categories (                        -- свои группы номенклатуры (дерево)
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_id bigint REFERENCES categories,
  name      text NOT NULL,
  sort      int NOT NULL DEFAULT 0
);

CREATE TABLE products (                          -- модель
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  model_code          text NOT NULL UNIQUE,      -- SH1023
  name                text NOT NULL,
  brand               text,
  category_id         bigint REFERENCES categories,
  kaspi_category_code text,                      -- 'Master - Pens' / категория обуви для API импорта
  manufacturer_code   text,                      -- артикул производителя; основа Manufacturer code карточек (2.10)
  attrs               jsonb NOT NULL DEFAULT '{}', -- свои характеристики: сезон, пол, материал...
  kaspi_attrs         jsonb NOT NULL DEFAULT '{}', -- атрибуты Kaspi, общие для всех цветов: {"Shoes*Season": "демисезон"} (2.10)
  description         text,
  is_archived         boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE variants (                          -- ЕДИНИЦА УЧЁТА = оффер на Kaspi
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id         bigint NOT NULL REFERENCES products,
  article            text NOT NULL UNIQUE,       -- свой артикул SH1023-BK-27; SKU оффера по умолчанию
  color              text,
  size               text,
  attrs              jsonb NOT NULL DEFAULT '{}', -- свои прочие характеристики варианта
  kaspi_attrs        jsonb NOT NULL DEFAULT '{}', -- атрибуты Kaspi размера: {"Shoes*Size": "33", "Shoes*Manufacturer size": "33"} (2.10)
  is_archived        boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON variants (product_id);

CREATE TABLE variant_offers (                    -- оффер варианта в магазине организации
  org_id           bigint NOT NULL REFERENCES organizations,
  variant_id       bigint NOT NULL REFERENCES variants,
  sku              text NOT NULL                 -- SKU продавца в кабинете этой организации (offer.code в заказах)
                   CHECK (sku ~ '^[A-Za-z0-9_/-]{1,20}$'), -- Гид: цифры, латиница, «_», «-», до 20; «/» принят шаблоном Excel
  kaspi_product_code text,                       -- код карточки, к которой привязан оффер (106188867); NULL = не привязан
  on_kaspi         boolean NOT NULL DEFAULT true, -- включать в прайс-лист организации
  kaspi_offer_name text,                         -- offer.name — как товар назван в её магазине
  preorder_days    smallint CHECK (preorder_days BETWEEN 1 AND 30), -- предзаказ в прайс-листе при нулевом остатке
  min_stock        int NOT NULL DEFAULT 0,       -- порог алерта «мало»
  PRIMARY KEY (org_id, variant_id),
  UNIQUE (org_id, sku)                           -- SKU уникален в магазине; в разных организациях может совпадать
);
CREATE INDEX ON variant_offers (kaspi_product_code);

CREATE TABLE variant_sku_aliases (               -- старые автоартикулы Kaspi → вариант
  org_id     bigint NOT NULL REFERENCES organizations, -- автоартикул присвоен в магазине этой организации
  sku        text NOT NULL,                      -- '106188867_856951571'
  variant_id bigint NOT NULL REFERENCES variants,
  source     text NOT NULL DEFAULT 'kaspi_auto',
  valid_to   timestamptz,
  PRIMARY KEY (org_id, sku)
);
-- сопоставление offer.code заказа организации: variant_offers (org_id, sku) → variant_sku_aliases (org_id, sku)
-- при смене SKU оффера старый SKU автоматически уходит в алиасы этой организации

CREATE TABLE variant_barcodes (                  -- GTIN / NTIN / временный код НКТ
  barcode    text PRIMARY KEY CHECK (barcode ~ '^[0-9]{8,14}$'),
  variant_id bigint NOT NULL REFERENCES variants,
  kind       text NOT NULL CHECK (kind IN ('GTIN','NTIN','TEMP')),
  is_primary boolean NOT NULL DEFAULT false,
  nct_status text,                               -- последний status из POST /v2/nct
  valid_to   date                                -- для TEMP (30 дней)
);
CREATE UNIQUE INDEX ON variant_barcodes (variant_id) WHERE is_primary;

CREATE TABLE counterparties (                    -- поставщики, Kaspi, госорганы, прочие (общие для организаций)
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name    text NOT NULL,
  bin     text UNIQUE,                           -- 971240001315 АО «Kaspi Bank», 150540002688 ТОО «Kaspi Магазин»...
  kind    text NOT NULL CHECK (kind IN ('supplier','kaspi','state','owner','other')),
  phone   text,
  comment text
);

CREATE TABLE accounts (                          -- денежные счета организации
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id          bigint NOT NULL REFERENCES organizations,
  name            text NOT NULL,                 -- «Kaspi Pay», «Наличные», «Личная карта»
  kind            text NOT NULL CHECK (kind IN ('kaspi_pay','cash','card','personal')),
  iban            text UNIQUE,                   -- расчётный счёт; выписка привязывается по IBAN
  opening_balance numeric(14,2) NOT NULL DEFAULT 0,
  opening_date    date NOT NULL,
  is_active       boolean NOT NULL DEFAULT true,
  UNIQUE (id, org_id)                            -- цель ORG_ACC
);

CREATE TABLE expense_items (                     -- статьи доходов/расходов (ДДС + ОПиУ)
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code      text NOT NULL UNIQUE,
  name      text NOT NULL,
  parent_id bigint REFERENCES expense_items,
  kind      text NOT NULL CHECK (kind IN (
              'sales_income',      -- поступление от Kaspi за продажи
              'commission',        -- комиссия ТОО «Kaspi Магазин» (с НДС)
              'processing',        -- процессинг ТОО «Kaspi Pay»
              'marketing',         -- реклама, бонусы за акции/отзывы
              'logistics',         -- доставка продавца, Kaspi Доставка, транспорт
              'packaging', 'payroll', 'rent', 'tax', 'other_opex',
              'supplier_payment',  -- оплата поставщику (не расход ОПиУ — уходит в себестоимость)
              'owner_withdrawal',  -- личные нужды
              'owner_contribution',-- личное пополнение
              'transfer')),        -- перевод между своими счетами
  in_pnl    boolean NOT NULL,                    -- попадает ли в ОПиУ
  is_system boolean NOT NULL DEFAULT false       -- системные статьи не удаляются
);

CREATE TABLE price_types (
  id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE,                     -- KASPI (продажная), MIN (нижняя граница), RRP, PURCHASE_PLAN; KASPI_OLD (цена до скидки, oldprice в прайс-листе) — предложение, 4.6
  name text NOT NULL
);

-- Справочника ставок комиссий нет: ставка зависит от категории и меняется Kaspi.
-- Факт по каждой строке приходит в отчёте «Продажи» (kaspi_report_rows) — там же копится история.
-- Для оценки до загрузки отчёта — представление kaspi_commission_rate_latest (раздел 2.7)
-- и ставка по умолчанию settings.commission_default.
```

## 2.5. Документы склада и цен

```sql
CREATE TABLE receipts (                          -- Поступление товаров
  DOC_EXT('receipt'),
  supplier_id     bigint REFERENCES counterparties,
  warehouse_id    bigint NOT NULL,
  supplier_doc_no text,
  extra_costs     numeric(14,2) NOT NULL DEFAULT 0, -- доставка от поставщика и т.п. → распределяется в себестоимость
  total_amount    numeric(14,2) NOT NULL DEFAULT 0,
  ORG_WH                                         -- склад той же организации
);
CREATE TABLE receipt_lines (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt_id  bigint NOT NULL REFERENCES receipts ON DELETE CASCADE,
  line_no     int NOT NULL,
  variant_id  bigint NOT NULL REFERENCES variants,
  qty         int NOT NULL CHECK (qty > 0),
  price       numeric(14,2) NOT NULL,            -- закупочная цена за штуку
  amount      numeric(14,2) NOT NULL,            -- qty * price
  extra_alloc numeric(14,2) NOT NULL DEFAULT 0,  -- доля extra_costs пропорционально amount
  cost_amount numeric(14,2) NOT NULL             -- amount + extra_alloc → в регистр
);

CREATE TABLE write_offs (                        -- Списание (брак, потеря, образцы)
  DOC_EXT('write_off'),
  warehouse_id bigint NOT NULL,
  reason       text NOT NULL CHECK (reason IN ('defect','loss','sample','other')),
  expense_item_id bigint REFERENCES expense_items, -- статья ОПиУ «Списание брака»
  ORG_WH
);
CREATE TABLE write_off_lines (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  write_off_id bigint NOT NULL REFERENCES write_offs ON DELETE CASCADE,
  line_no      int NOT NULL,
  variant_id   bigint NOT NULL REFERENCES variants,
  qty          int NOT NULL CHECK (qty > 0),
  cost_amount  numeric(14,2)                     -- заполняется пересчётом себестоимости
);

CREATE TABLE transfers (                         -- Перемещение (основной ↔ брак) внутри одной организации
  DOC_EXT('transfer'),
  from_warehouse_id bigint NOT NULL,
  to_warehouse_id   bigint NOT NULL,
  CHECK (from_warehouse_id <> to_warehouse_id),
  FOREIGN KEY (from_warehouse_id, org_id) REFERENCES warehouses (id, org_id),
  FOREIGN KEY (to_warehouse_id,   org_id) REFERENCES warehouses (id, org_id) -- между организациями нельзя
);
CREATE TABLE transfer_lines (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id bigint NOT NULL REFERENCES transfers ON DELETE CASCADE,
  variant_id  bigint NOT NULL REFERENCES variants,
  qty         int NOT NULL CHECK (qty > 0)
);

CREATE TABLE stocktakes (                        -- Инвентаризация
  DOC_EXT('stocktake'),
  warehouse_id bigint NOT NULL,
  ORG_WH
);
CREATE TABLE stocktake_lines (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stocktake_id bigint NOT NULL REFERENCES stocktakes ON DELETE CASCADE,
  variant_id   bigint NOT NULL REFERENCES variants,
  qty_book     int NOT NULL,                     -- по учёту на doc_date
  qty_fact     int NOT NULL,                     -- посчитано
  cost_amount  numeric(14,2)                     -- для излишков — по текущей средней
);

CREATE TABLE price_sets (                        -- Установка цен
  DOC_EXT('price_set'),
  price_type_id bigint NOT NULL REFERENCES price_types,
  source        text NOT NULL DEFAULT 'manual'   -- режим «system»: manual | competitor_suggestion | import
                CHECK (source IN ('manual','competitor_suggestion','import',
                                  'kaspi_catalog',     -- режим «kaspi_cabinet»: из Excel-каталога кабинета
                                  'kaspi_storefront',  -- режим «kaspi_cabinet»: своя цена на витрине (J18)
                                  'kaspi_order'))      -- режим «kaspi_cabinet»: basePrice из нового заказа
);                                               -- источники kaspi_* создаются системой сразу проведёнными
CREATE TABLE price_set_lines (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  price_set_id bigint NOT NULL REFERENCES price_sets ON DELETE CASCADE,
  variant_id   bigint NOT NULL REFERENCES variants,
  old_price    numeric(14,2),                    -- для истории и отчёта «что поменяли»
  new_price    numeric(14,2) NOT NULL CHECK (new_price >= 0)
);

CREATE TABLE prices (                            -- периодический регистр сведений (история цен), у каждой организации свои
  variant_id    bigint NOT NULL REFERENCES variants,
  price_type_id bigint NOT NULL REFERENCES price_types,
  valid_from    timestamptz NOT NULL,            -- = documents.doc_date установки цен
  price         numeric(14,2) NOT NULL,
  REG_DOC,                                       -- org_id, doc_id = price_sets.id, line_id = price_set_lines.id
  PRIMARY KEY (org_id, variant_id, price_type_id, valid_from)
);
CREATE INDEX ON prices (doc_id);
-- текущая цена
CREATE VIEW current_prices AS
SELECT DISTINCT ON (org_id, variant_id, price_type_id) org_id, variant_id, price_type_id, price, valid_from
FROM prices WHERE valid_from <= now()
ORDER BY org_id, variant_id, price_type_id, valid_from DESC;
```

## 2.6. Kaspi: заказы, возвраты, каталог, прайс-лист

```sql
CREATE TABLE kaspi_orders (                      -- своя копия заказов (API отдаёт окно 14 дней)
  DOC_EXT('kaspi_order'),                        -- documents: number = code, doc_date = creationDate,
                                                 -- status = 'posted' с первой синхронизации (раздел 4.0)
  code                     text NOT NULL,        -- '1164118065' — бизнес-ключ, = «Номер заказа» в отчёте
  api_id                   text NOT NULL,        -- 'MTE2NDExODA2NQ' — только для вызовов API (токеном своей организации)
  status                   text NOT NULL,        -- статус Kaspi (не статус проведения!):
                                                 -- APPROVED_BY_BANK | ACCEPTED_BY_MERCHANT | COMPLETED |
                                                 -- CANCELLED | CANCELLING | KASPI_DELIVERY_RETURN_REQUESTED | RETURNED
  state                    text NOT NULL,        -- NEW | SIGN_REQUIRED | PICKUP | DELIVERY | KASPI_DELIVERY | ARCHIVE
  created_at_kaspi         timestamptz NOT NULL, -- creationDate (epoch ms)
  approved_by_bank_at      timestamptz,
  accepted_at              timestamptz,          -- когда увидели ACCEPTED_BY_MERCHANT (из status_log)
  completed_at             timestamptz,          -- completionDate = дата продажи и чека
  cancelled_at             timestamptz,
  cancellation_reason      text,                 -- BUYER_CANCELLATION_HIMSELF ...
  pre_order                boolean NOT NULL DEFAULT false,
  total_price              numeric(14,2) NOT NULL, -- сумма товаров
  delivery_cost            numeric(14,2) NOT NULL DEFAULT 0, -- оплачено покупателем
  delivery_cost_for_seller numeric(14,2) NOT NULL DEFAULT 0, -- расход продавца
  delivery_mode            text,                 -- DELIVERY_LOCAL | DELIVERY_PICKUP | ...
  is_kaspi_delivery        boolean NOT NULL DEFAULT false,
  payment_mode             text,                 -- PREPAID ...
  pickup_point_id          text,                 -- '8188001_PP1' (префикс = merchantId организации)
  warehouse_id             bigint,               -- склад организации по kaspi_store_id
  customer_name            text,                 -- имя (без телефона: он маскирован и неустойчив)
  customer_key             text,                 -- customer.id как есть — для повторных покупок, если стабилен [проверить]
  city                     text,                 -- deliveryAddress.town
  address                  jsonb,                -- deliveryAddress целиком
  is_settled               boolean NOT NULL DEFAULT false, -- деньги получены и сверены (см. kaspi_settlements)
  source                   text NOT NULL DEFAULT 'api' -- api | report (восстановлен из отчёта «Продажи», J3)
                           CHECK (source IN ('api','report')),
  awaiting_report          boolean NOT NULL DEFAULT false, -- старше окна API, статус ждёт отчёта «Продажи»
  raw                      jsonb,                -- последний ответ API (NULL у source='report')
  first_seen_at            timestamptz NOT NULL DEFAULT now(),
  last_synced_at           timestamptz NOT NULL DEFAULT now(),
  ORG_WH,
  UNIQUE (org_id, code),                         -- уникальность кода между магазинами не предполагаем [проверить]
  UNIQUE (org_id, api_id)
);
CREATE INDEX ON kaspi_orders (org_id, status);
CREATE INDEX ON kaspi_orders (org_id, completed_at);
CREATE INDEX ON kaspi_orders (org_id, created_at_kaspi);

CREATE TABLE kaspi_order_lines (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id            bigint NOT NULL REFERENCES kaspi_orders ON DELETE CASCADE,
  entry_number        int NOT NULL,               -- entryNumber
  api_id              text NOT NULL,              -- 'MTE2...IyMw' = code##entry
  offer_code          text NOT NULL,              -- SKU как пришёл
  offer_name          text,
  variant_id          bigint REFERENCES variants, -- NULL = не сопоставлено → алерт
  category_code       text,
  master_product_code text,                       -- из product.data.id (base64 → 106188867)
  qty                 int NOT NULL,
  base_price          numeric(14,2) NOT NULL,
  total_price         numeric(14,2) NOT NULL,
  delivery_cost       numeric(14,2) NOT NULL DEFAULT 0,
  cost_amount         numeric(14,2),              -- себестоимость на дату продажи (из пересчёта)
  UNIQUE (order_id, entry_number)
);
CREATE INDEX ON kaspi_order_lines (variant_id);

CREATE TABLE kaspi_order_status_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    bigint NOT NULL REFERENCES kaspi_orders ON DELETE CASCADE,
  status      text NOT NULL,
  state       text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(), -- когда сервис увидел переход
  source      text NOT NULL                       -- sync | admin | bot
);

CREATE TABLE order_line_charges (                 -- удержания и расходы по позиции заказа
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_line_id    bigint REFERENCES kaspi_order_lines ON DELETE CASCADE, -- NULL = на уровне заказа
  order_id         bigint NOT NULL REFERENCES kaspi_orders ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN (
                     'commission',        -- с НДС
                     'processing',
                     'bonus_product', 'bonus_review',
                     'kaspi_delivery', 'seller_delivery',
                     'delivery_income')), -- доход: доставка, оплаченная покупателем (знак +)
  amount           numeric(14,2) NOT NULL,          -- расход > 0, доход < 0 не используем: знак по kind
  amount_net       numeric(14,2),                   -- без НДС (для комиссии)
  source           text NOT NULL CHECK (source IN ('estimate','report','api')),
  allocated        boolean NOT NULL DEFAULT false, -- распределено по весу (многопозиционный заказ)
  report_row_id    bigint,                          -- ссылка на строку отчёта «Продажи»
  UNIQUE NULLS NOT DISTINCT (order_id, order_line_id, kind)
);

CREATE TABLE kaspi_returns (                      -- Возврат по заказу Kaspi
  DOC_EXT('kaspi_return'),
  order_id      bigint NOT NULL REFERENCES kaspi_orders,
  kaspi_status  text,                             -- статус-основание (RETURNED / KASPI_DELIVERY_RETURN_REQUESTED)
  reason        text
);
CREATE TABLE kaspi_return_lines (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  return_id     bigint NOT NULL REFERENCES kaspi_returns ON DELETE CASCADE,
  order_line_id bigint NOT NULL REFERENCES kaspi_order_lines,
  qty           int NOT NULL CHECK (qty > 0),
  warehouse_id  bigint NOT NULL REFERENCES warehouses, -- основной или брак — решает пользователь;
                                                 -- чужая организация отсекается FK ORG_WH в stock_moves при проведении
  cost_amount   numeric(14,2)                    -- = себестоимость исходной продажи
);

CREATE TABLE kaspi_catalog_imports (              -- загрузка Excel-каталога из кабинета организации
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      bigint NOT NULL REFERENCES organizations, -- создаёт variant_offers и алиасы этой организации
  file_name   text NOT NULL,
  file_sha256 text NOT NULL,
  imported_by bigint REFERENCES users,
  imported_at timestamptz NOT NULL DEFAULT now(),
  rows_total  int, rows_matched int, rows_created int
);
CREATE TABLE kaspi_catalog_rows (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id    bigint NOT NULL REFERENCES kaspi_catalog_imports ON DELETE CASCADE,
  sku          text NOT NULL,
  model        text, brand text,
  price        numeric(14,2),
  stocks       jsonb,                           -- {"PP1":"5","PP2":"no"}
  variant_id   bigint REFERENCES variants,     -- результат сопоставления
  action       text                            -- matched | created | alias | skipped
);

CREATE TABLE kaspi_price_exports (                -- журнал выгрузок цен (XML-снимок / пилотный API)
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id     bigint NOT NULL REFERENCES organizations, -- у каждой организации свой прайс-лист
  at         timestamptz NOT NULL DEFAULT now(),
  method     text NOT NULL CHECK (method IN ('xml','api')),
  items      int NOT NULL,
  sha256     text,                             -- хэш прайс-листа: пересобирать, только если изменился
  status     text NOT NULL,                    -- ok | error
  response   jsonb,
  payload    bytea                             -- gzip XML для истории (хранить 30 дней)
);
```

## 2.7. Финансы: отчёт «Продажи», выписка, ручные операции

```sql
CREATE TABLE kaspi_report_imports (               -- Excel Kaspi Pay → «Продажи» (кабинет одной организации)
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      bigint NOT NULL REFERENCES organizations, -- БИН/ИИН в шапке файла сверяется с organizations.bin_iin
  file_name   text NOT NULL,
  file_sha256 text NOT NULL,
  period_from date, period_to date,             -- из строки 2 файла
  rows_total  int,
  imported_by bigint REFERENCES users,
  imported_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE kaspi_report_rows (                  -- строка «Детальная информация по операциям»
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id           bigint NOT NULL REFERENCES kaspi_report_imports,
  org_id              bigint NOT NULL REFERENCES organizations, -- = kaspi_report_imports.org_id
  order_code          text NOT NULL,            -- «Номер заказа (ID/RRN)» = kaspi_orders.code той же организации
  op_type             text NOT NULL             -- «Тип операции»: Покупка → purchase, Возврат → return
                      CHECK (op_type IN ('purchase','return')),
  is_delivery         boolean NOT NULL,         -- «Детали покупки» = «Доставка»
  details             text,                     -- «Ручка … 4 шт.»
  op_at               timestamptz NOT NULL,     -- «Дата операции» + «Время»
  accounting_date     date NOT NULL,            -- «Дата учета операции» = дата пакета в выписке
  payment_type        text, payment_type2 text,
  purchase_doc_no     text NOT NULL,            -- «№ документа Покупки/Возврата»: = № документа в выписке
                                                -- (покупка — пакетное поступление, возврат — отдельное списание)
  commission_doc_no   text,                     -- = № документа комиссии ТОО «Kaspi Магазин» в выписке
                                                -- (у возврата — свой отдельный документ)
  processing_doc_no   text,                     -- = № документа ТОО «Kaspi Pay»
  delivery_doc_no     text,                     -- Kaspi Доставка
  -- ВСЕ суммы хранятся со знаком, как в файле: тогда Σ строк по номеру документа = сумме строки выписки
  -- и для покупок, и для возвратов, без отдельных правил знака
  amount              numeric(14,2) NOT NULL,   -- «Сумма операции»
  amount_to_credit    numeric(14,2),            -- «Сумма к зачислению/списанию»
  commission          numeric(14,2),            -- с НДС (у покупки отрицательная)
  commission_net      numeric(14,2),
  commission_rate_net numeric(7,4),
  processing          numeric(14,2),
  processing_rate     numeric(7,4),
  bonus_product       numeric(14,2),
  bonus_review        numeric(14,2),
  kaspi_delivery      numeric(14,2),
  order_id            bigint REFERENCES kaspi_orders,   -- NULL = заказ ещё не синхронизирован
  order_line_id       bigint REFERENCES kaspi_order_lines, -- только если в заказе одна товарная позиция:
                                                -- многопозиционный заказ в отчёте = одна строка (раздел 4.4)
  raw                 jsonb NOT NULL,           -- все 39 колонок по заголовкам
  UNIQUE (org_id, order_code, purchase_doc_no, op_type, is_delivery, details)
);                                              -- повторная загрузка периода = upsert, без дублей

-- последняя фактическая ставка по категории Kaspi (вместо справочника ставок), по каждой организации
CREATE VIEW kaspi_commission_rate_latest AS
SELECT DISTINCT ON (r.org_id, l.category_code)
       r.org_id,
       l.category_code,
       r.commission_rate_net AS rate_net,       -- 9.95 в файле → храним 0.0995
       r.processing_rate,
       r.op_at               AS seen_at         -- когда ставка последний раз встречалась
FROM kaspi_report_rows r
JOIN kaspi_order_lines l ON l.id = r.order_line_id
WHERE NOT r.is_delivery
  AND r.op_type = 'purchase'
  AND r.commission_rate_net IS NOT NULL
ORDER BY r.org_id, l.category_code, r.op_at DESC;

-- ставка для оценки: последняя по категории в этой организации, иначе по умолчанию (организации или общая)
-- SELECT COALESCE(cr.rate_net, (s.value->>'rate_net')::numeric) ...
--   FROM kaspi_order_lines l JOIN kaspi_orders o ON o.id = l.order_id
--   LEFT JOIN kaspi_commission_rate_latest cr ON cr.org_id = o.org_id AND cr.category_code = l.category_code
--   CROSS JOIN LATERAL (SELECT value FROM settings WHERE key = 'commission_default'
--                         AND (org_id = o.org_id OR org_id IS NULL) ORDER BY org_id NULLS LAST LIMIT 1) s

CREATE TABLE bank_imports (                       -- выписка Kaspi Pay = документ «Загрузка выписки»
  DOC_EXT('bank_import'),                         -- проводится после разнесения строк (раздел 4.0)
  account_id  bigint NOT NULL,                    -- определяется по IBAN из файла → организация документа
  format      text NOT NULL CHECK (format IN ('1c','xlsx')),
  file_name   text NOT NULL, file_sha256 text NOT NULL,
  period_from date, period_to date,
  opening_balance numeric(14,2), closing_balance numeric(14,2), -- для контроля итогов
  imported_by bigint REFERENCES users,
  imported_at timestamptz NOT NULL DEFAULT now(),
  ORG_ACC
);

CREATE TABLE bank_lines (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id         bigint NOT NULL REFERENCES bank_imports,
  account_id        bigint NOT NULL REFERENCES accounts, -- = bank_imports.account_id
  doc_no            text NOT NULL,              -- 232363795
  op_at             timestamptz NOT NULL,
  amount            numeric(14,2) NOT NULL,     -- + поступление, − списание
  counterparty_name text,
  counterparty_bin  text,
  knp               text,                       -- 190 | 851 | 342 | 010 ...
  purpose           text,
  rule_id           bigint,                     -- сработавшее правило
  expense_item_id   bigint REFERENCES expense_items,
  match_status      text NOT NULL DEFAULT 'new' -- new | classified | matched | manual
                    CHECK (match_status IN ('new','classified','matched','manual')),
  cash_op_id        bigint,                     -- сопоставленный ручной документ (чтобы не задвоить)
  UNIQUE (account_id, doc_no, amount)
);

CREATE TABLE statement_rules (                    -- правила разнесения строк выписки
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id          bigint REFERENCES organizations, -- NULL = для всех организаций; своё правило важнее общего
  priority        int NOT NULL,
  knp             text,                         -- NULL = любой
  counterparty_bin text,
  purpose_regex   text,                         -- '(?i)продажи с kaspi\.kz за'
  direction       smallint,                     -- 1 приход / −1 расход / NULL
  expense_item_id bigint NOT NULL REFERENCES expense_items,
  action          text NOT NULL                 -- sales_payout | commission | processing |
                                                -- owner_withdrawal | owner_contribution | tax | expense
);

CREATE TABLE cash_ops (                           -- Ручная денежная операция (расход/приход)
  DOC_EXT('cash_op'),
  account_id       bigint NOT NULL,
  direction        smallint NOT NULL CHECK (direction IN (1,-1)),
  amount           numeric(14,2) NOT NULL CHECK (amount > 0),
  expense_item_id  bigint NOT NULL REFERENCES expense_items,
  counterparty_id  bigint REFERENCES counterparties,
  to_account_id    bigint,                       -- перевод между счетами своей организации
  receipt_id       bigint REFERENCES receipts,   -- оплата поставщику по поступлению
  alloc_scope      text NOT NULL DEFAULT 'store' -- store | category | product | variant | order
                   CHECK (alloc_scope IN ('store','category','product','variant','order')),
  alloc_ref_id     bigint,                       -- id категории/модели/варианта/заказа
  period_from date, period_to date,             -- период, к которому относится расход (реклама за месяц)
  bank_line_id     bigint REFERENCES bank_lines, -- для счёта Kaspi Pay: строка выписки, подтвердившая операцию
  ORG_ACC,
  FOREIGN KEY (to_account_id, org_id) REFERENCES accounts (id, org_id) -- между организациями нельзя
);
```

## 2.8. Регистры (движения)

Все регистры ссылаются на документ через `REG_DOC`: движение может существовать только у документа со статусом `posted` и только в его организации ([раздел 4.0](04-posting.md)). Склад и счёт в движении проверяются `ORG_WH` / `ORG_ACC`, поэтому они тоже принадлежат этой организации.

```sql
CREATE TABLE stock_moves (                        -- остатки и себестоимость (регистр накопления)
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL,
  variant_id   bigint NOT NULL REFERENCES variants,
  warehouse_id bigint NOT NULL,
  qty          int NOT NULL,                     -- + приход, − расход
  cost_amount  numeric(14,2) NOT NULL DEFAULT 0, -- со знаком qty; расходы заполняет пересчёт
  kind         text NOT NULL CHECK (kind IN
               ('receipt','sale','return','write_off','transfer_out','transfer_in','adjust')),
  REG_DOC,                                       -- receipt | write_off | transfer | stocktake | kaspi_order | kaspi_return
  ORG_WH
);
CREATE INDEX ON stock_moves (org_id, variant_id, occurred_at, id); -- себестоимость считается в пределах организации
CREATE INDEX ON stock_moves (doc_id);

CREATE TABLE reserve_moves (                      -- поштучный резерв под позицию заказа
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at   timestamptz NOT NULL,
  variant_id    bigint NOT NULL REFERENCES variants,
  warehouse_id  bigint NOT NULL,
  order_line_id bigint NOT NULL REFERENCES kaspi_order_lines,
  qty           int NOT NULL,                    -- + резерв (снятие резерва = удаление при перепроведении)
  is_preorder   boolean NOT NULL DEFAULT false,  -- резерв без наличия → в отчёт «К закупке»
  REG_DOC,                                       -- kaspi_order
  ORG_WH
);
CREATE INDEX ON reserve_moves (org_id, variant_id);
CREATE INDEX ON reserve_moves (doc_id);

CREATE TABLE sales_moves (                        -- продажи: количество и суммы (регистр оборотов)
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sale_date     timestamptz NOT NULL,            -- completed_at (продажа) / doc_date (возврат)
  order_id      bigint NOT NULL REFERENCES kaspi_orders,
  order_line_id bigint NOT NULL REFERENCES kaspi_order_lines,
  variant_id    bigint NOT NULL REFERENCES variants,
  qty           int NOT NULL,                    -- − для возврата
  revenue       numeric(14,2) NOT NULL,          -- total_price строки (− для возврата)
  cost_amount   numeric(14,2) NOT NULL DEFAULT 0,
  REG_DOC                                        -- kaspi_order | kaspi_return
);
CREATE INDEX ON sales_moves (org_id, sale_date);
CREATE INDEX ON sales_moves (variant_id, sale_date);
CREATE INDEX ON sales_moves (doc_id);

CREATE TABLE money_moves (                        -- движения денег по счетам (ДДС)
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at     timestamptz NOT NULL,
  account_id      bigint NOT NULL,
  amount          numeric(14,2) NOT NULL,         -- + приход / − расход
  expense_item_id bigint NOT NULL REFERENCES expense_items,
  counterparty_id bigint REFERENCES counterparties,
  order_id        bigint REFERENCES kaspi_orders, -- если операция относится к одному заказу
  REG_DOC,                                        -- cash_op | bank_import (line_id = bank_lines.id)
  ORG_ACC
);
CREATE INDEX ON money_moves (account_id, occurred_at);
CREATE INDEX ON money_moves (doc_id);

CREATE TABLE kaspi_settlements (                  -- взаиморасчёты с Kaspi по заказу
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL,
  order_id    bigint NOT NULL REFERENCES kaspi_orders,
  amount      numeric(14,2) NOT NULL,            -- + Kaspi должен нам, − мы должны Kaspi / получено
  kind        text NOT NULL CHECK (kind IN (
                'sale',            -- +brutto при выдаче (COMPLETED)          → документ kaspi_order
                'delivery_income', -- +доставка, оплаченная покупателем       → kaspi_order
                'payout',          -- −поступление в выписке (КНП 190)        → bank_import
                'refund',          -- −сумма возврата                         → kaspi_return
                'refund_paid')),   -- +списание возврата в выписке            → bank_import
  REG_DOC
);
CREATE INDEX ON kaspi_settlements (order_id);
CREATE INDEX ON kaspi_settlements (doc_id);
-- баланс по заказу = 0 → заказ оплачен полностью; > 0 через 2 дня после выдачи → алерт

CREATE TABLE stock_daily (                        -- снимок на конец дня (для оборачиваемости и графиков)
  day          date NOT NULL,
  org_id       bigint NOT NULL REFERENCES organizations, -- = организация склада, для отчётов без JOIN
  variant_id   bigint NOT NULL REFERENCES variants,
  warehouse_id bigint NOT NULL REFERENCES warehouses,
  qty          int NOT NULL,
  cost_amount  numeric(14,2) NOT NULL,
  reserved     int NOT NULL,
  PRIMARY KEY (day, variant_id, warehouse_id)
);                                                -- производная таблица, не регистр: REG_DOC нет

CREATE TABLE cost_dirty (                         -- очередь пересчёта себестоимости (J4)
  org_id     bigint NOT NULL REFERENCES organizations, -- средняя считается внутри организации
  variant_id bigint NOT NULL REFERENCES variants,
  from_at    timestamptz NOT NULL,                -- пересчитывать движения начиная с этой даты
  PRIMARY KEY (org_id, variant_id)
);
-- пометка при проведении и отмене проведения:
-- INSERT ... ON CONFLICT (org_id, variant_id) DO UPDATE SET from_at = LEAST(cost_dirty.from_at, EXCLUDED.from_at)
```

## 2.9. Цены конкурентов

```sql
CREATE TABLE price_watch_runs (                  -- прогон по ассортименту одной организации
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      bigint NOT NULL REFERENCES organizations, -- is_me = продавец с её merchantId
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  city_id     text NOT NULL,                    -- код города Kaspi (Астана)
  status      text NOT NULL,                    -- running | ok | partial | error
  items_total int, items_ok int, items_failed int
);

CREATE TABLE competitor_offers (                  -- сырые предложения со страницы карточки
  run_id         bigint NOT NULL REFERENCES price_watch_runs ON DELETE CASCADE,
  product_code   text NOT NULL,                  -- код карточки Kaspi
  merchant_id    text NOT NULL,
  merchant_name  text,
  price          numeric(14,2) NOT NULL,
  merchant_rating numeric(3,2),
  delivery_info  text,
  position       int,                            -- место в списке продавцов
  is_me          boolean NOT NULL,
  PRIMARY KEY (run_id, product_code, merchant_id)
);

CREATE TABLE price_watch_results (                -- итог по варианту за прогон
  run_id          bigint NOT NULL REFERENCES price_watch_runs ON DELETE CASCADE,
  variant_id      bigint NOT NULL REFERENCES variants,
  my_price        numeric(14,2),
  min_price       numeric(14,2),                 -- минимум среди чужих
  min_merchant    text,
  offers_count    int,
  my_position     int,
  diff            numeric(14,2),                 -- my_price − min_price
  diff_pct        numeric(7,4),
  floor_price     numeric(14,2),                 -- max(MIN-цена, себестоимость × (1 + мин. маржа) + удержания)
  suggested_price numeric(14,2),                 -- max(floor_price, min_price − шаг)
  PRIMARY KEY (run_id, variant_id)
);
```

## 2.10. Карточки Kaspi: справочники и создание через API

Процесс и экран — [12.3](12-processes.md#через-свой-экран-и-api), методы API — [`kaspi_api/README.md`, раздел 3](../kaspi_api/README.md#3-создание-карточек-товаров). Этап 3.

**Где хранятся атрибуты Kaspi.** Карточка Kaspi = модель в одном цвете, размеры — товары внутри неё. Поэтому атрибуты лежат на трёх уровнях, все `jsonb` вида `{"<код атрибута Kaspi>": <значение>}`: значение — строка, число, булево или массив строк для многозначных, как в API.

| Уровень | Колонка | Пример |
| --- | --- | --- |
| модель — общее для всех цветов | `products.kaspi_attrs` | `Shoes*Model`, `Shoes*Material`, `Shoes*Season`, `Shoes*Gender` |
| цвет = карточка | `kaspi_card_groups.kaspi_attrs` | `Shoes*Colour` |
| размер | `variants.kaspi_attrs` | `Shoes*Size`, `Shoes*Manufacturer size` |

`jsonb`, а не `json`: значения сравниваются (изменились ли атрибуты, одинаковы ли у размеров), ключ-код атрибута не повторяется. Читать — `jsonb_pretty()` или экран. Тексты запросов и ответов Kaspi, наоборот, хранятся `json`: там важен точный текст, который ушёл и пришёл.

Атрибуты храним только у карточек, которые создаём сами. Содержимое чужих карточек — общий ресурс Kaspi, его копия не ведётся ([`kaspi_codes.md`, 7.3](../kaspi_codes.md)).

Справочники Kaspi одинаковы для всех организаций, поэтому без `org_id`; загружаются токеном любой активной организации (J20). Формат их ответов известен не полностью, поэтому рядом с разобранными полями хранится исходный объект (`raw`).

```sql
CREATE TABLE kaspi_categories (                  -- справочник категорий Kaspi (общий)
  code        text PRIMARY KEY,                  -- 'Master - Girl boots'
  title       text,                              -- русское название, если API отдаёт [проверить]
  parent_code text,                              -- родитель, если API отдаёт [проверить]
  is_leaf     boolean,                           -- товар можно создать только в листовой
  raw         jsonb NOT NULL,                    -- объект из classification/categories как есть
  fetched_at  timestamptz NOT NULL
);

CREATE TABLE kaspi_category_synonyms (           -- свои русские синонимы для поиска категории
  category_code text NOT NULL REFERENCES kaspi_categories ON DELETE CASCADE,
  synonym       text NOT NULL,                   -- 'ботинки детские'
  PRIMARY KEY (category_code, synonym)
);
CREATE INDEX ON kaspi_category_synonyms (lower(synonym));

CREATE TABLE kaspi_category_attributes (         -- атрибуты категории (общий)
  category_code text NOT NULL REFERENCES kaspi_categories ON DELETE CASCADE,
  code          text NOT NULL,                   -- 'Shoes*Manufacturer code'
  type          text NOT NULL,                   -- 'string'; другие значения [проверить]
  multi_valued  boolean NOT NULL,                -- multiValued: value — массив до 32
  mandatory     boolean NOT NULL,                -- mandatory: без него товар не отправляется
  has_values    boolean,                         -- есть список допустимых значений [проверить, как понять]
  raw           jsonb NOT NULL,
  fetched_at    timestamptz NOT NULL,
  PRIMARY KEY (category_code, code)
);

CREATE TABLE kaspi_attribute_values (            -- допустимые значения атрибута (общий)
  category_code  text NOT NULL,
  attribute_code text NOT NULL,
  value          text NOT NULL,                  -- 'демисезон' — передаётся в API слово в слово
  raw            jsonb,
  fetched_at     timestamptz NOT NULL,
  PRIMARY KEY (category_code, attribute_code, value),
  FOREIGN KEY (category_code, attribute_code) REFERENCES kaspi_category_attributes ON DELETE CASCADE
);

CREATE TABLE kaspi_value_map (                   -- своё значение → значение Kaspi, запоминается при выборе
  attribute_code text NOT NULL,                  -- 'Shoes*Colour'
  own_value      text NOT NULL,                  -- 'red' (variants.color)
  kaspi_value    text NOT NULL,                  -- 'красный'
  PRIMARY KEY (attribute_code, own_value)
);

CREATE TABLE kaspi_card_groups (                 -- цвет модели = одна карточка Kaspi
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id        bigint NOT NULL REFERENCES products,
  color             text NOT NULL,               -- = variants.color вариантов этой группы
  manufacturer_code text NOT NULL UNIQUE,        -- Manufacturer code и familyId: 'F-4393-red'
  title             text,                        -- название на витрине, 1–1024, без категории в начале
  description       text,                        -- 1–7000; пусто → products.description
  kaspi_attrs       jsonb NOT NULL DEFAULT '{}', -- атрибуты цвета: {"Shoes*Colour": "красный"}
  attrs_stale       boolean NOT NULL DEFAULT false, -- сменилась категория или справочник: требует правки
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, color)
);

CREATE TABLE product_images (                    -- фото карточки (цветовой группы)
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  card_group_id bigint NOT NULL REFERENCES kaspi_card_groups ON DELETE CASCADE,
  sort          smallint NOT NULL,               -- 1 = главное
  source        text NOT NULL CHECK (source IN ('url','file')),
  url           text,                            -- source = url: ссылка на свой сайт
  file_path     text,                            -- source = file: файл на томе VPS
  public_token  text UNIQUE,                     -- source = file: /media/<token>/<файл> для Kaspi
  width         int,
  height        int,
  bytes         int,
  checked_at    timestamptz,                     -- проверено: скачивается, 500×500–5000×5000, до 25 МБ
  CHECK ((source = 'url' AND url IS NOT NULL) OR
         (source = 'file' AND file_path IS NOT NULL AND public_token IS NOT NULL)),
  UNIQUE (card_group_id, sort)
);

CREATE TABLE kaspi_product_imports (             -- загрузка карточек через products/import
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id         bigint NOT NULL REFERENCES organizations, -- чьим токеном отправляется
  product_id     bigint NOT NULL REFERENCES products,
  status         text NOT NULL CHECK (status IN ('queued','needs_fix','uploaded','finished','failed')),
  kaspi_code     text,                           -- код загрузки (UUID) из ответа Kaspi
  request_body   json,                           -- JSON, который ушёл в Kaspi, как есть
  result_body    json,                           -- последний ответ import/result как есть
  errors         int,
  warnings       int,
  skipped        int,
  total          int,
  error_text     text,                           -- needs_fix / failed: почему
  created_by     bigint REFERENCES users,
  created_at     timestamptz NOT NULL DEFAULT now(),
  sent_at        timestamptz,
  last_polled_at timestamptz,
  finished_at    timestamptz,
  UNIQUE (id, org_id)
);
CREATE INDEX ON kaspi_product_imports (status) WHERE status IN ('queued','uploaded');

CREATE TABLE kaspi_product_import_items (        -- строка загрузки: один SKU
  import_id  bigint NOT NULL REFERENCES kaspi_product_imports ON DELETE CASCADE,
  sku        text NOT NULL,                      -- variant_offers.sku организации загрузки
  variant_id bigint NOT NULL REFERENCES variants,
  state      text,                               -- state из import/result как есть: FINISHED, …
  message    text,                               -- текст ошибки Kaspi по SKU
  PRIMARY KEY (import_id, sku)
);
```
