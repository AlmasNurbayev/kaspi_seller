[← Архитектура](../architecture/README.md)

# Kaspi Shop API: что известно

Справочник по API Магазина на Kaspi.kz: методы, поля, ограничения и то, чего в API нет. Здесь — только факты об API. Как система ими пользуется — в разделах архитектуры: заказы — [1.3–1.4](../architecture/01-kaspi-answers.md), [4.1](../architecture/04-posting.md), задания — [5](../architecture/05-jobs.md), создание карточек — [12.3](../architecture/12-processes.md). Коды и SKU подробно — [`../kaspi_codes.md`](../kaspi_codes.md).

Метки: **[факт]** — проверено запросом или на сохранённом ответе; **[док]** — написано в Kaspi Гиде; **[вывод]** — заключение, которое стоит проверить; **[проверить]** — неизвестно.

## Сохранённые ответы

Файлы в этой папке — реальные запросы и ответы. Данные покупателей в ответах с заказами (`customer`: имя, телефон, `id`; `deliveryAddress`: улица, дом, квартира, подъезд, этаж, координаты) перед коммитом заменяются заглушками («Покупатель N», `+0(000)-000-00-00`, «улица, 1», координаты 0), город остаётся (см. `CLAUDE.md`, «Секреты и данные»).

| Файл | Что это |
| --- | --- |
| [`GET orders_list_response.json`](<GET orders_list_response.json>) | `GET /v2/orders`: 15 заказов, 14 `COMPLETED`, `meta.totalCount`. Обезличен 28.11.2026 |
| [`GET order_entries_response.json`](<GET order_entries_response.json>) | `GET /v2/orders/{id}/entries`: позиция заказа |
| [`GET products_import_schema_response.json`](<GET products_import_schema_response.json>) | `GET /products/import/schema`: JSON Schema импорта, 28.11.2026 |
| [`POST import_goods_body.json`](<POST import_goods_body.json>) | тело `POST /products/import`: модель `F-4393`, цвет `red`, размеры 33–36 |
| `GET import_result?i=076f1ba2-….json` | `GET /products/import/result`: итог загрузки 7 товаров, все `FINISHED` |
| [`price_list.xsd`](price_list.xsd) | XSD XML прайс-листа: из устаревшего PDF Гида, дополнена по образцу (раздел 7) |
| [`price_list_example.xml`](price_list_example.xml) | актуальный образец XML прайс-листа из Гида |
| [`POST orders_request`](<POST orders_request>) | `POST /v2/orders`: принять заказ (`ACCEPTED_BY_MERCHANT`), идентификаторы заменены заглушками |
| [`POST orders_response.json`](<POST orders_response.json>) | ответ на принятие заказа |

Новый образец ответа кладите сюда с именем `<МЕТОД> <путь>_response.json` и добавляйте строку в таблицу.

## 1. Общее

| Что | Значение | |
| --- | --- | --- |
| Базовый адрес | `https://kaspi.kz/shop/api/` (в Postman `{{host}}` = `https://kaspi.kz/shop/`) | **[факт]** |
| Авторизация | заголовок `X-Auth-Token: <токен>`. Токен свой у каждой организации (магазина); в системе хранится зашифрованным ([7](../architecture/07-security.md)) | **[факт]** |
| Без токена | `401`, `{"message":"Full authentication is required to access this resource.", "access-denied":true, "cause":"NOT AUTHENTICATED"}` | **[факт]**, 28.11.2026 |
| Формат `/v2/*` | JSON:API: `data[]` с `id`, `type`, `attributes`, `relationships`; связанные объекты в `included`; `Content-Type: application/vnd.api+json` | **[факт]** |
| Формат `/products/*` | обычный JSON; импорт отправляется с `Content-Type: text/plain`, `Accept: application/json` | **[док]** |
| Даты | миллисекунды Unix epoch: `1795600277026` → 25.11.2026 14:51 (UTC+5) | **[факт]** |
| Идентификаторы | `id` в `/v2/*` — base64 от бизнес-кода (`MTE2MzgxNzIxNw` → `1163817217`). Хранить как непрозрачную строку, ключами не использовать ([`kaspi_codes.md`, 1.1](../kaspi_codes.md)) | **[факт]** |
| Лимиты частоты запросов | не описаны | **[проверить]** |

## 2. Заказы

### 2.1. Список: `GET /v2/orders`

| Параметр | Значение | |
| --- | --- | --- |
| `filter[orders][creationDate][$ge]` | **обязателен**, миллисекунды, **не раньше `now − 14 дней`**. Без него список не отдаётся | **[факт]** |
| `filter[orders][creationDate][$le]` | верхняя граница, миллисекунды | **[док]** |
| `filter[orders][state]` | `NEW`, `SIGN_REQUIRED`, `PICKUP`, `DELIVERY`, `KASPI_DELIVERY`, `ARCHIVE` | **[док]** |
| `filter[orders][status]`, `[deliveryType]`, `[signatureRequired]` | дополнительные фильтры | **[док]** |
| `page[number]`, `page[size]` | размер страницы до 100 | **[док]** |

Фильтра по дате изменения статуса нет **[док]**. 14 дней — это глубина истории: заказ старше 14 дней в списке больше не появится ([1.4](../architecture/01-kaspi-answers.md)).

Ответ: `data[]`, `included`, `meta` (`pageCount`, `totalCount`) **[факт]**.

Атрибуты заказа **[факт]**: `code` (номер заказа), `creationDate`, `approvedByBankDate`, `state`, `status`, `totalPrice`, `deliveryCost`, `deliveryCostForSeller`, `deliveryMode`, `isKaspiDelivery`, `paymentMode`, `pickupPointId` (`8188001_PP1` = ID продавца + склад), `preOrder`, `signatureRequired`, `assembled`, `cancellationReason`, `customer`, `deliveryAddress`. Связи: `entries`, `user`.

**SKU в списке нет** — состав заказа отдельным запросом (2.3) **[факт]**.

Деньги в заказе — только `totalPrice`, `deliveryCost` (оплатил покупатель) и `deliveryCostForSeller` (расход продавца). **Комиссий, процессинга, бонусов и рекламы в API нет** **[факт]** — они только в отчёте «Продажи» ([1.3](../architecture/01-kaspi-answers.md)).

### 2.2. Один заказ по номеру

`GET /v2/orders?filter[orders][code]={code}` — в примере Гида без дат **[док]**. Отдаёт ли он заказ старше 14 дней — **[проверить]**.

### 2.3. Позиции заказа: `GET /v2/orders/{id}/entries`

Атрибуты позиции **[факт]**: `entryNumber` (номер позиции, ключ строки вместе с номером заказа), `offer` (`code` = **SKU продавца**, `name`), `quantity`, `basePrice`, `totalPrice`, `deliveryCost`, `category` (`code` вида `Master - Pens`), `unitType`, `weight`, `isImeiRequired`. Связи: `product` (карточка, `masterproducts`, `id` = base64 кода карточки), `deliveryPointOfService`.

### 2.4. Карточка товара позиции: `GET /v2/orderentries/{id}/product`

Характеристики карточки (master product) по проданной позиции; `id` позиции — base64 от `{номер заказа}##{entryNumber}` **[факт]**.

### 2.5. Статусы и их смена

`status` заказа: `APPROVED_BY_BANK`, `ACCEPTED_BY_MERCHANT`, `COMPLETED`, `CANCELLED`, `CANCELLING`, `KASPI_DELIVERY_RETURN_REQUESTED`, `RETURNED` **[док]**. Новый заказ приходит в `state = NEW` со `status = APPROVED_BY_BANK` — оплачен и ждёт решения продавца **[вывод]**. Как каждый статус проводится в учёте — [4.1](../architecture/04-posting.md), процесс принятия — [12.6](../architecture/12-processes.md).

### 2.6. Принять заказ: `POST /v2/orders`

[Запрос](<POST orders_request>) и [ответ](<POST orders_response.json>) сохранены **[факт]**:

```http
POST https://kaspi.kz/shop/api/v2/orders
Content-Type: application/vnd.api+json
X-Auth-Token: <токен организации>

{
  "data": {
    "type": "orders",
    "id": "<id заказа — base64, api_id>",
    "attributes": { "code": "<номер заказа>", "status": "ACCEPTED_BY_MERCHANT" }
  }
}
```

- В теле нужны **оба** идентификатора: `id` (base64, `kaspi_orders.api_id`) и `code` (номер заказа) **[факт]**.
- Ответ — тот же заказ в JSON:API: `data.attributes.status = "ACCEPTED_BY_MERCHANT"`, связи `user` и `entries`, `included: []` **[факт]**. Остальные атрибуты заказа в ответе не приходят — их забирает синхронизация (J1).
- Что приходит при повторном принятии, при попытке принять отменённый заказ и при ошибке — **[проверить]**.
- Есть ли у продавца срок на принятие, после которого Kaspi отменяет заказ сам, — **[проверить]**.

### 2.7. Отменить заказ

Тот же `POST /v2/orders` со `status = "CANCELLED"` и причиной **[док]**. Точный формат тела (имя поля причины, допустимые значения) не сохранён — **[проверить]**. В ответах списка встречается `cancellationReason: BUYER_CANCELLATION_HIMSELF` **[факт]**.

Завершение заказа с SMS-кодом покупателя — в кабинете, через API не делается.

## 3. Создание карточек товаров

### 3.1. Справочники

| Метод | Что отдаёт | |
| --- | --- | --- |
| `GET /products/classification/categories` | категории | **[факт]**; формат ответа (есть ли признак «листовая» и родитель) **[проверить]** |
| `GET /products/classification/attributes?c=Master - Girl boots` | атрибуты категории | **[факт]** |
| `GET /products/classification/attribute/values?c=Master - Girl boots&a=Shoes*Size` | допустимые значения атрибута | **[факт]**; формат ответа **[проверить]** |

В параметрах `c` и `a` есть пробелы и `*`, их нужно кодировать: `Master%20-%20Girl%20boots`, `Shoes%2ASize`.

Атрибут в ответе `attributes` **[факт]**:

```json
{ "code": "Shoes*Manufacturer code", "type": "string", "multiValued": false, "mandatory": true }
```

- `mandatory` — атрибут обязателен для категории;
- `multiValued` — `value` передаётся массивом;
- `type` — тип значения; кроме `"string"` значения не известны **[проверить]**.

Какие атрибуты имеют список допустимых значений, по этому ответу не видно **[проверить]**.

Коды атрибутов свои в каждой категории: `Shoes*Model`, `Shoes*Size`, `Clothes*Size` **[факт]**. Значения — русские строки («ботинки», «натуральная кожа», «демисезон», «красный»). Что будет, если передать значение не из справочника, — ошибка импорта или возврат с модерации — **[проверить]**.

### 3.2. Схема импорта

`GET /products/import/schema`.

JSON Schema draft-04, [сохранена](<GET products_import_schema_response.json>) 28.11.2026 **[факт]**. Массив от 1 до **10 000** товаров. Лишние поля запрещены (`additionalProperties: false`).

| Поле | Обяз. | Ограничения |
| --- | --- | --- |
| `sku` | да | строка 1–64; «уникальный идентификатор для поиска товара в каталоге» |
| `title` | да | 1–1024; название на витрине **без названия категории** в начале («Смартфон», «Холодильник») |
| `brand` | да | 1–256; идёт в фильтр «Бренд» на витрине |
| `category` | да | 1–512; код **листовой** категории, шаблон `^Master ?-[a-zA-Z_\s\d-]+$`, например `Master - Photo cameras` |
| `description` | нет | 1–7000; краткое описание на странице товара, обычно основные характеристики списком |
| `familyId` | нет | 1–256; товары с одинаковым значением объединяются в семейство |
| `attributes[]` | да | 1–256 штук, каждый `{code, value}`, других полей нет. `code` — 1–256, вида `Категория*…*атрибут`, уникален в категории. `value` — строка 1–256, число, булево или массив 1–32 уникальных строк (только для многозначных) |
| `images[]` | да | минимум 1, без повторов; каждый `{url}`, `url` — 1–1024, `http(s)://`, формат URI. Ссылка должна скачиваться и отдавать картинку, редиректы допускаются |
| `barcode` | нет | 8–14 цифр; NTIN или GTIN из Национального каталога |
| `unit` | нет | `pieces`, `weight`, `piecesWeight`, `metered`, `linearMetered`, `packageMetered`, `sheetMetered`, `piecesMetered` |
| `unitAmount` | нет | 1–256, строка; шаг веса |
| `weight` | нет | устарело, вместо него `unitAmount` |

**Коды ошибок проверки** в схеме: `JSON_SCHEMA_FIELD_REQUIRED`, `JSON_SCHEMA_MIN_LENGTH`, `JSON_SCHEMA_MAX_LENGTH`, `JSON_SCHEMA_INVALID_TYPE`, `JSON_SCHEMA_INVALID_ENUM`, `JSON_SCHEMA_ADDITIONAL_FIELD_RESTRICTED`, `JSON_SCHEMA_MIN_ITEMS`, `JSON_SCHEMA_MAX_ITEMS`, `JSON_SCHEMA_NON_UNIQUE_ITEMS`, `JSON_SCHEMA_INVALID_CATEGORY_PATTERN`, `JSON_SCHEMA_INVALID_ATTRIBUTE_CODE_PATTERN`, `JSON_SCHEMA_INVALID_BARCODE_PATTERN`, `JSON_SCHEMA_INVALID_URL_PATTERN`, `JSON_SCHEMA_INVALID_URI_PATTERN` **[факт]**. Приходят ли они в `import/result` — **[проверить]**.

### 3.3. Отправка товаров

`POST /products/import`.

Заголовки: `X-Auth-Token`, `Accept: application/json`, `Content-Type: text/plain` **[док]**. Тело — JSON-массив товаров по схеме 3.2, [образец](<POST import_goods_body.json>).

Ответ: `{"code": "<код загрузки>", "status": "UPLOADED"}` **[док]**. Код загрузки — UUID, например `076f1ba2-7728-4468-8c46-51656ddbd8de` **[факт]**.

### 3.4. Результат импорта

`GET /products/import/result?i={код загрузки}`.

```json
{
  "errors": 0, "warnings": 0, "skipped": 0, "total": 7,
  "result": { "B-4706-GRY|19": { "state": "FINISHED" }, "B-4706-GRY|20": { "state": "FINISHED" } }
}
```

**[факт]**, сохранённый ответ (сокращён). `errors`, `warnings`, `skipped` — число товаров с ошибкой, предупреждением, пропущенных; `total` — всего в загрузке; `result` — итог по каждому SKU.

- Известно только состояние `FINISHED`. Другие состояния и текст ошибок по SKU — **[проверить]**.
- В реальном ответе ключи — SKU без пробела в начале (в примере Гида был `" Testsku"`) **[факт]**.
- **SKU с символом `|`** (`B-4706-GRY|19`) импорт принял **[факт]**. Гид для артикула называет только цифры, латиницу, `_` и `-` до 20 знаков, а схема импорта разрешает до 64 знаков. Примет ли такой SKU прайс-лист — **[проверить]**.

### 3.5. Размеры и цвета

- **`Manufacturer code`** (атрибут, например `Shoes*Manufacturer code`): одинаковое значение у всех товаров модели. Повторные загрузки с тем же кодом **добавляют размеры и цвета в уже созданные карточки** **[док]**.
- **`familyId`**: одинаковое значение объединяет товары в семейство **[факт: схема]**, но **только в пределах одной загрузки** **[док]**.
- В [образце](<POST import_goods_body.json>) переданы оба с одним значением `F-4393-red` — модель в одном цвете, размеры различаются атрибутами `Shoes*Size` и `Shoes*Manufacturer size` **[факт]**.

### 3.6. Фото

API скачивает фото по `images[].url` сам **[факт: схема]**. Ограничений на файл в API и схеме нет. Требования кабинета (Kaspi Гид, «Требования к фотографиям товаров», ред. 27.12.2024) **[док]**, что API проверяет то же — **[вывод]**:

- разрешение от 500×500 до 5000×5000 пикселей, файл до 25 МБ;
- хорошее качество, без водяных знаков; товар в фокусе и занимает основную часть кадра;
- разные ракурсы, без упаковки; в кадре нет предметов вне комплекта, у набора видны все элементы.

Формат файла, соотношение сторон, количество фото, фон и требования к главному фото не указаны **[проверить]**.

### 3.7. Что происходит после импорта

Модерация, где товар виден в кабинете и как узнать её итог через API, в Гиде API не описано **[проверить]**. В кабинете новые карточки проходят вкладки «На проверке», «Требуют доработок», «Отклонены» раздела «Нераспознанные товары»; проверка до 3 рабочих дней **[док]**. Цена и остатки задаются отдельно — прайс-листом **[вывод]**. Можно ли повторной загрузкой того же `sku` исправить карточку, вернутую на доработку, — **[проверить]**.

## 4. Штрихкоды: `POST /v2/nct`

Привязывает GTIN или NTIN к **коду карточки** (`masterSku`), а не к SKU. Тело `{"items": [{"masterSku": "106188867", "barcode": "…"}]}`, `Content-Type: application/vnd.api+json` **[док]**. В ответе `merchantUid` и `items[].status`: `OK`, `ALREADY_ADDED`, `FOUND_MULTIPLE`, `NOT_FOUND`, `INCORRECT_BARCODE`, `MASTER_SKU_NOT_FOUND`, `EMPTY_MASTER_SKU`, `NON_UNIQUE_MASTER_SKU`. Порядок ответа может не совпадать с запросом — сопоставлять по паре `(masterSku, barcode)` **[док]**. Подробно — [`kaspi_codes.md`, 8.3](../kaspi_codes.md).

При создании карточки штрихкод можно передать сразу полем `barcode` в импорте (3.2) **[факт: схема]**.

## 5. Чего в API нет

| Нужно | Чем заменяется |
| --- | --- |
| Список своих офферов | Excel «Управление товарами → Прайс-лист → Скачать в Excel» ([1.1](../architecture/01-kaspi-answers.md)) |
| Привязка оффера к существующей карточке | вручную в кабинете ([12.1](../architecture/12-processes.md)) |
| Цены и остатки | XML прайс-лист по ссылке, Kaspi читает его раз в ~60 минут **[док]** (раздел 7); пилотного API цен нет ([1.6](../architecture/01-kaspi-answers.md)) |
| Комиссии, процессинг, бонусы, реклама | отчёт Kaspi Pay «Продажи» ([1.3](../architecture/01-kaspi-answers.md)) |
| Заказы старше 14 дней списком | своя копия заказов; поштучно по номеру (2.2) и отчёт «Продажи» ([1.4](../architecture/01-kaspi-answers.md)) |
| Итог модерации новой карточки | вкладки кабинета; код карточки — из первого заказа ([12.3](../architecture/12-processes.md)) |
| Цены конкурентов | публичная страница карточки на kaspi.kz — неофициальный источник ([5](../architecture/05-jobs.md)) |

## 6. Открытые вопросы

- Отдаёт ли `GET /v2/orders?filter[orders][code]=` заказ старше 14 дней.
- Принятие заказа: ответ при повторном принятии и при отменённом заказе; есть ли срок на принятие. Формат тела отмены и список причин.
- Лимиты частоты запросов.
- Формат ответов `classification/categories` и `classification/attribute/values`; все значения `type` атрибута; как понять, что у атрибута есть список значений.
- Что будет при значении атрибута не из справочника.
- Все значения `state` в `import/result`, как выглядят ошибки; приходят ли коды `JSON_SCHEMA_*`.
- Можно ли повторной загрузкой того же `sku` исправить карточку.
- Как узнать итог модерации и код новой карточки.
- Формат и количество фото.
- Ставится ли `unit = pieces` по умолчанию.
- Примет ли прайс-лист SKU с `|`, который принял импорт.

## 7. XML прайс-лист (не API, но тоже интеграция)

Цены и остатки идут не через API, а файлом, который Kaspi читает по ссылке примерно раз в 60 минут **[док]**. Тот же файл — единственный путь, которым новый SKU попадает в «Нераспознанные → Без привязки» ([12.1, шаг 5](../architecture/12-processes.md)).

Актуальный образец — [`price_list_example.xml`](price_list_example.xml), из Kaspi Гида **[док]**. Схема — [`price_list.xsd`](price_list.xsd): восстановлена из устаревшего PDF Гида «Структура XSD» и дополнена по образцу. Адрес схемы из образца (`http://kaspi.kz/kaspishopping.xsd`) отвечает 404 **[факт]**.

| Элемент | Обяз. | Что |
| --- | --- | --- |
| `kaspi_catalog` (`xmlns="kaspiShopping"`, атрибут `date`) | да | корень; внутри по порядку `company`, `merchantid`, `offers` |
| `offer` (атрибут `sku`) | да | одна строка ассортимента; `sku` обязателен, `rownumber` — служебный |
| `model` | да | название и модификация, «описывает товар однозначно»; кабинет ищет по нему карточку при привязке |
| `brand` | нет | производитель |
| `availabilities/availability` (`storeId`, `available`, `stockCount`, `preOrder`) | нет | склад, наличие `yes`/`no`, количество, срок предзаказа в днях. `stockCount` и `preOrder` — по образцу Гида, в PDF-схеме их нет |
| `deliveryOptions/deliveryOption` (`city`, `priceToDoor`, `timeToDoor`, …) | нет | доставка по городам |
| `price` **или** `cityprices/cityprice` (`cityId`) | **да, одно из двух** | цена — целое число (`unsignedLong`), атрибут `oldprice` — старая цена. **Строки без цены не бывает** |

- Прайс-лист — **полный снимок ассортимента**: оффер, которого нет в файле, снимается с продажи **[док]**.
- Excel — тоже прайс-лист: загрузка Excel в кабинете может перекрыть XML и наоборот **[проверить]**. Excel-режим недоступен при разных ценах по городам и складах не PP1–PP5 **[док]**. Позиции, загруженные Excel без цены, попали в «Без привязки» с ценой «-» **[факт: кабинет, 28.11.2026]**.
- Попадает ли в «Без привязки» строка XML с `available="no"` — **[проверить]**.
- **Скидка — атрибут `oldprice`.** У `price` и `cityprice` есть необязательный атрибут `oldprice` — цена до скидки (по XSD) **[факт]**. Так его использует другой продавец в своём прайс-листе **[факт: чужой XML, 2026]**:

  ```xml
  <offer sku="2761005454">
    <model>65681 юбка в26 р. 48 274 голубо-цветной</model>
    <brand>GERRY WEBER</brand>
    <availabilities>
      <availability available="yes" stockCount="2" storeId="12000030"/>
    </availabilities>
    <price oldprice="64500">32300</price>
  </offer>
  ```

  Как это выглядит на витрине (зачёркнутая цена, процент скидки), проверяет ли Kaspi, что `oldprice` больше `price`, и есть ли правила против завышенной «старой» цены — **[проверить]**. Как это ложится на учёт — [4.6](../architecture/04-posting.md).
- **`storeId` бывает не только `PP1`–`PP5`:** в том же файле — числовой код склада `12000030` **[факт]**. `storeId` — код склада из «Склады и магазины» кабинета, у разных магазинов он разный.

## Источники

- Kaspi Гид — список заказов: https://guide.kaspi.kz/partner/ru/shop/api/orders/q3201
- Состав заказа (orderentries): https://guide.kaspi.kz/partner/ru/shop/api/orders/q3203
- Товар из позиции заказа (masterproducts): https://guide.kaspi.kz/partner/ru/shop/api/orders/q3207
- API Магазина (что умеет): https://guide.kaspi.kz/partner/ru/shop/api/general/q3192
- Импорт товаров: https://guide.kaspi.kz/partner/ru/shop/api/goods/q3219
- JSON-схема импорта: https://guide.kaspi.kz/partner/ru/shop/api/goods/q3223
- Результат импорта: https://guide.kaspi.kz/partner/ru/shop/api/goods/q3222
- Размеры и цвета (familyId, Manufacturer code): https://guide.kaspi.kz/partner/ru/shop/api/goods/q4817
- Штрихкоды `/v2/nct`: https://guide.kaspi.kz/partner/ru/shop/api/goods/q5185
- Требования к фото: https://guide.kaspi.kz/partner/ru/shop/goods/card/q2233
- Структура XSD прайс-листа: https://guide.kaspi.kz/partner/ru/shop/documents/struktura-xsd
