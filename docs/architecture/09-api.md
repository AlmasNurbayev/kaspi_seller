[← Оглавление](README.md)

# 9. HTTP API (кратко)

Все запросы, кроме входа, справочников общих данных и прайс-листа, выполняются в организации из заголовка `X-Org-Id`. Прайс-лист определяет организацию по своему `feed_token`.

```
POST   /api/v1/auth/login | /logout          GET /api/v1/auth/me  (+ список доступных организаций)
GET    /api/v1/orgs                           POST/PUT /api/v1/orgs (admin)   POST /api/v1/orgs/{id}/check-token
GET    /api/v1/products?q=&category=          POST/PUT /api/v1/products, /variants
POST   /api/v1/variants/{id}/aliases          POST /api/v1/variants/{id}/barcodes
GET    /api/v1/stock?date=&warehouse=&group=  GET  /api/v1/stock/movements?from=&to=&group=
GET    /api/v1/docs?type=&status=&from=&to=&q=          (журнал документов: таблица documents)
CRUD   /api/v1/docs/{receipts|write-offs|transfers|stocktakes|price-sets|cash-ops|kaspi-returns}
POST   /api/v1/docs/{id}/post | /unpost | /mark-deleted | /unmark   (по documents.id, вид берётся из реестра)
GET    /api/v1/orders?status=&from=&to=&q=    GET  /api/v1/orders/{code}
POST   /api/v1/orders/{code}/accept | /cancel | /repost
POST   /api/v1/imports/kaspi-catalog | /kaspi-sales-report | /bank-statement   (multipart)
GET    /api/v1/reports/{dashboard|sales|unit-economics|turnover|orders-stats|cashflow|reconcile|pnl|competitors|to-buy}
POST   /api/v1/jobs/{name}/run   (сессия admin/manager или X-Job-Token) → 202 {run_id} | 409
GET    /api/v1/jobs/runs?job=&status=          GET  /api/v1/jobs/runs/{id}
GET    /feed/{token}/kaspi.xml
```

Ответы в JSON, суммы — строками (`"4.62"`), чтобы не терять точность в JS. Любой отчёт выгружается в xlsx (`?format=xlsx`).
