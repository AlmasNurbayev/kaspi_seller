[← Архитектура](../architecture/README.md)

# Макеты экранов

Снимок двух холстов на **28.11.2026**: статичный HTML и PNG. Рабочие версии — холсты в Claude (доступ только у владельца), здесь — копия на момент снимка.

Макеты статичные, данные в них примерные (организации, остатки, цены, коды карточек, имена). Стиль — нейтральный, близкий к Ant Design. HTML открывается в браузере без сервера; шрифты Inter и JetBrains Mono подгружаются из Google Fonts, без сети будет системный шрифт. Ссылки между экранами одного холста работают.

## Эскизы экранов — [`sketches/`](sketches/)

Холст «kaspishop — эскизы экранов» (https://claude.ai/artifact/A3ZsZ6LyMdCiaSkTUrcdMB). Десктоп — 1440 px по ширине, телефон — 390×844. Экраны описаны в [разделе 6](../architecture/06-screens.md).

| Раздел | Экран | Скриншот | HTML |
| --- | --- | --- | --- |
| Справочники | Номенклатура | [PNG](sketches/ref-catalog.png) | [HTML](sketches/ref-catalog.html) |
| Справочники | Карточка варианта | [PNG](sketches/ref-variant.png) | [HTML](sketches/ref-variant.html) |
| Справочники | Организация | [PNG](sketches/ref-organization.png) | [HTML](sketches/ref-organization.html) |
| Документы | Журнал документов | [PNG](sketches/doc-journal.png) | [HTML](sketches/doc-journal.html) |
| Документы | Поступления — список | [PNG](sketches/doc-receipt-list.png) | [HTML](sketches/doc-receipt-list.html) |
| Документы | Поступление товаров | [PNG](sketches/doc-receipt.png) | [HTML](sketches/doc-receipt.html) |
| Документы | Быстрое поступление с телефона | [PNG](sketches/doc-receipt-mobile.png) | [HTML](sketches/doc-receipt-mobile.html) |
| Документы | Заказы Kaspi | [PNG](sketches/doc-orders.png) | [HTML](sketches/doc-orders.html) |
| Документы | Заказ Kaspi — карточка | [PNG](sketches/doc-order.png) | [HTML](sketches/doc-order.html) |
| Документы | Установка цен | [PNG](sketches/doc-price-set.png) | [HTML](sketches/doc-price-set.html) |
| Документы | Расход с телефона | [PNG](sketches/doc-cash-op-mobile.png) | [HTML](sketches/doc-cash-op-mobile.html) |
| Обработки | Импорт каталога Kaspi | [PNG](sketches/proc-catalog-import.png) | [HTML](sketches/proc-catalog-import.html) |
| Обработки | Загрузка отчёта «Продажи» | [PNG](sketches/proc-sales-report.png) | [HTML](sketches/proc-sales-report.html) |
| Обработки | Загрузка выписки Kaspi Pay | [PNG](sketches/proc-bank-import.png) | [HTML](sketches/proc-bank-import.html) |
| Обработки | Несопоставленное | [PNG](sketches/proc-unmatched.png) | [HTML](sketches/proc-unmatched.html) |
| Компоненты | Боковое меню | [PNG](sketches/part-sidebar.png) | [HTML](sketches/part-sidebar.html) |

Импорт каталога есть в обоих холстах: здесь — общий вид загрузки, в 12.2 Б — разбор офферов, которых нет в системе.

## Привязка и добавление товара (12.1–12.3)

Холст «kaspishop — экраны привязки и добавления товара» (https://claude.ai/artifact/L21MYxLGv68gcoZjDveNtw). 1280 px по ширине.

| Экран | Процесс | Скриншот | HTML |
| --- | --- | --- | --- |
| Оффер варианта: SKU, код карточки, строка прайс-листа | [12.1, шаг 2](../architecture/12-processes.md#шаг-2-подробно-оффер-и-его-sku) | [PNG](12.1-offer.png) | [HTML](12.1-offer.html) |
| Ожидают привязки | [12.1, шаги 5–7](../architecture/12-processes.md#шаг-6-подробно-привязка-в-кабинете) | [PNG](12.1-binding.png) | [HTML](12.1-binding.html) |
| Импорт каталога Kaspi: сопоставление | [12.2 Б](../architecture/12-processes.md#вариант-б-оффер-есть-в-кабинете-но-системе-неизвестен) | [PNG](12.2b-catalog-import.png) | [HTML](12.2b-catalog-import.html) |
| Новая карточка Kaspi (через API) | [12.3](../architecture/12-processes.md#экран-новая-карточка-kaspi) | [PNG](12.3-new-card.png) | [HTML](12.3-new-card.html) |
| Загрузки карточек на Kaspi | [12.3](../architecture/12-processes.md#через-свой-экран-и-api) | [PNG](12.3-imports.png) | [HTML](12.3-imports.html) |

## Как обновить снимок

1. Выгрузить файлы холста (`project/*.dc.html`) в папку.
2. Развернуть шаблоны в статичный HTML скриптом [`scripts/mockup-render.js`](../../scripts/mockup-render.js): он выполняет `renderVals()` каждого экрана и раскрывает `sc-for`, `sc-if`, `{{…}}` и `dc-import` (боковое меню). Третий аргумент — соответствие «экран холста → имя файла»:

```bash
node scripts/mockup-render.js <папка с .dc.html> docs/mockups/sketches '{"Main":"ref-catalog","Journal":"doc-journal"}'
```

3. Снять PNG headless-браузером: ширина — как у экрана на холсте, высота — чтобы помещалось боковое меню (1250 для десктопа):

```bash
chrome --headless=new --hide-scrollbars --window-size=1440,1250 --screenshot=ref-catalog.png ref-catalog.html
```

4. Поменять дату снимка в начале этого файла.
