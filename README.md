# SellAuth x Digiseller (plati.market) on Cloudflare Workers

🌐 **English** | 🇷🇺 **Русский** (ниже)

---

## Part 1 — English

A Worker that uses **Digiseller (plati.market)** as the payment processor for a
SellAuth store: the buyer pays on Digiseller's own checkout with all of its native
payment methods, and the goods are delivered by SellAuth. No third-party gateway
(Lava/Platega/…) is involved.

### How it works

```
1. The buyer clicks the payment method button in the SellAuth checkout
      → redirect to GET https://<worker>/start?invoice={id}&ref={unique_id}&amount={price}&currency={currency}&email={email}
2. The Worker reads the invoice from the SellAuth API (amount/currency from the
   invoice, NOT the URL), authenticates with Digiseller (POST /api/apilogin,
   sign = SHA256(api_key + timestamp)) and creates a one-off Digiseller product
   "Оплата заказа <id>" priced exactly at the invoice amount in the invoice
   currency (RUB | USD | EUR), with placeholder text content
3. The Worker answers with an auto-submitting FORM POST to Digiseller's checkout
      → https://oplata.info/asp2/pay.asp (id_d, typecurr, email, lang, failpage)
      the buyer pays with any plati.market payment method
4. Digiseller "Уведомления о продаже" (notifications) hit
      → (GET|POST) /digiseller/notify   (any parameters are accepted)
      the Worker ignores the parameters' names and re-checks the sale itself:
      POST /api/seller-sells/v2?token=... filtered by the order's product id
      → if a completed (non-refund) sale of at least the expected amount exists:
        GET SellAuth /invoices/{id}/process?mark_as_paid=true — goods delivered
5. Cron (every 5 min) delivers anything whose notification was lost
```

### Secrets (Worker → Settings → Variables and Secrets → Secret)

| Secret | Where to get it |
|---|---|
| `DIGISELLER_SELLER_ID` | Your numeric Digiseller seller ID |
| `DIGISELLER_API_KEY` | my.digiseller.com → **API → API keys** (key for the token auth; enable the '[Operations]: Invoice details' permission — it is required by the unique-code check) |
| `DIGISELLER_CATEGORY_ID` | Numeric ID of **your own store category** for the per-order products (Магазин → Категории — create a separate category, e.g. "Оплата заказов") |
| `SELLAUTH_API_KEY` | SellAuth → Account → Developers, scoped to the shop; enough permissions: read invoices + process them |
| `SELLAUTH_SHOP_ID` | Numeric SellAuth shop ID |

Plain variables in `wrangler.toml`: `SELLAUTH_SHOP_URL` (your storefront),
`DIGISELLER_MARKUP_PCT` (optional margin on the product price).

### Setup

#### Step 1. Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cheatandmate/digiseller-sellauth)

Click the button — Cloudflare copies the repository and shows a form for the secrets.
If the form does not ask for them: Worker → Settings → Variables and Secrets → Add →
type **Secret** (the five keys from the table below). Then open `https://<worker>.workers.dev/` —
it lists anything still missing.

#### Step 2. Digiseller notifications

In Digiseller → **Настройки → Уведомления (notify_settings.asp)**: set the sale
notification URL to `https://<worker>.workers.dev/digiseller/notify`. The exact
placeholder set does not matter — the Worker looks the sale up itself.
(Optional but recommended: the cron delivers anyway within ~5 minutes.)

#### Step 3. Payment method in SellAuth

SellAuth → Payment Methods → **Redirect to URL**:
```
https://<worker>.workers.dev/start?invoice={id}&ref={unique_id}&amount={price}&currency={currency}&email={email}
```

#### Step 4. Test checklist

Cheap order → the checkout form appears → pay on plati.market → SellAuth invoice
completed, goods delivered **once**. Check logs with
`npx wrangler tail --format pretty` (all decisions are logged).

### Notes and limitations

- Digiseller charges its **marketplace commission** on every sale — it replaces the
  gateway fee. The money lands in your Digiseller balance.
- One small product per order is created in your Digiseller catalog ("Оплата заказа
  N") — keep them in a dedicated category (`DIGISELLER_CATEGORY_ID`).
- The product is the till, not the goods: its content is a placeholder text; the
  real goods are delivered by SellAuth after the Worker marks the invoice paid.
- Amounts: SellAuth invoices in RUB/USD/EUR are supported natively (Digiseller has
  exactly these currencies); other invoice currencies are refused rather than
  mischarged. `DIGISELLER_MARKUP_PCT` adds a safety margin.
- Delivery requires a completed non-refund sale of **at least** the expected amount;
  the highest paid sale of the product is used.
- If Digiseller's API (login/product creation) fails, the buyer gets a clear error
  and nothing is charged.

---
---

# Часть 2 — Русский

Воркер, который делает **Digiseller (plati.market) платёжным процессором** для
магазина на SellAuth: покупатель платит в родном чекауте Digiseller со всеми его
способами оплаты, а товар выдаёт SellAuth. Сторонние шлюзы (Lava/Platega/…) не
участвуют.

## Как это работает

```
1. Покупатель нажимает кнопку способа оплаты в чекауте SellAuth
      → редирект на GET https://<worker>/start?invoice={id}&ref={unique_id}&amount={price}&currency={currency}&email={email}
2. Воркер читает инвойс из SellAuth API (сумма/валюта из инвойса, НЕ из URL),
   авторизуется в Digiseller (POST /api/apilogin, sign = SHA256(api_key + timestamp))
   и создаёт одноразовый товар «Оплата заказа <id>» ровно на сумму инвойса
   в валюте инвойса (RUB | USD | EUR) с текстом-заглушкой
3. Воркер отвечает автоотправкой FORM POST на чекаут Digiseller:
      → https://oplata.info/asp2/pay.asp (id_d, typecurr, email, lang, failpage)
      покупатель платит любым способом plati.market
4. Уведомления Digiseller («Уведомления о продаже») приходят на
      → (GET|POST) /digiseller/notify   (любые параметры)
      имена параметров не важны — воркер сам перепроверяет продажу:
      POST /api/seller-sells/v2?token=... по id товара заказа
      → если есть завершённая (не возврат) продажа минимум на ожидаемую сумму:
        GET SellAuth /invoices/{id}/process?mark_as_paid=true — товар выдан
5. Крон (каждые 5 минут) доставляет всё, чьё уведомление потерялось
```

## Секреты (Worker → Settings → Variables and Secrets → Secret)

| Секрет | Где взять |
|---|---|
| `DIGISELLER_SELLER_ID` | Твой числовой seller_id Digiseller |
| `DIGISELLER_API_KEY` | my.digiseller.com → **API → API keys** (ключ для авторизации токеном; включи право '[Operations]: Invoice details' — оно нужно для проверки уникального кода) |
| `DIGISELLER_CATEGORY_ID` | Числовой ID **своей категории магазина** для товаров-заглушек (Магазин → Категории — создай отдельную, например «Оплата заказов») |
| `SELLAUTH_API_KEY` | SellAuth → Account → Developers, привязать к магазину; достаточно прав: чтение инвойсов + процессинг |
| `SELLAUTH_SHOP_ID` | Числовой ID магазина SellAuth |

Обычные переменные в `wrangler.toml`: `SELLAUTH_SHOP_URL` (адрес витрины),
`DIGISELLER_MARKUP_PCT` (опциональная наценка на цену товара).

## Настройка

### Шаг 1. Деплой

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cheatandmate/digiseller-sellauth)

Нажми кнопку — Cloudflare скопирует репозиторий и покажет форму для секретов.
Если форма не спросила ключи: Worker → Settings → Variables and Secrets → Add →
тип **Secret** (пять ключей из таблицы выше). Потом открой `https://<worker>.workers.dev/` —
страница перечислит, чего ещё не хватает.

### Шаг 2. Уведомления в Digiseller

Digiseller → **Настройки → Уведомления (notify_settings.asp)**: укажи URL
уведомления о продаже `https://<worker>.workers.dev/digiseller/notify`. Точный
набор плейсхолдеров не важен — воркер сам перепроверяет продажу.
(Опционально: крон доставит и без уведомления, в течение ~5 минут.)
### Шаг 3. Кнопка в SellAuth

SellAuth → Payment Methods → **Redirect to URL**:
```
https://<worker>.workers.dev/start?invoice={id}&ref={unique_id}&amount={price}&currency={currency}&email={email}
```

### Шаг 4. Проверка

Дешёвый заказ → появляется форма оплаты → платишь на plati.market → инвойс в
SellAuth становится completed, товар выдан **один раз**. Логи:
`npx wrangler tail --format pretty` — там видны создание товара, проверка продажи
и выдача.

## Замечания и ограничения

- Digiseller берёт свою **комиссию маркетплейса** с каждой продажи — это вместо
  комиссии шлюза. Деньги оседают на балансе Digiseller.
- На каждый заказ создаётся маленький товар («Оплата заказа N») — держи их в
  отдельной категории (`DIGISELLER_CATEGORY_ID`).
- Товар — это касса, не сам товар: контент — текст-заглушка; реальный товар выдаёт
  SellAuth после того, как воркер пометит инвойс оплаченным.
- Суммы: инвойсы SellAuth в RUB/USD/EUR поддерживаются напрямую (у Digiseller ровно
  эти валюты); другие валюты инвойса отклоняются, а не берутся «на глаз».
  `DIGISELLER_MARKUP_PCT` добавляет запас к цене.
- Доставка требует завершённой продажи без возврата минимум на ожидаемую сумму;
  из продаж товара берётся самая крупная.
- Если API Digiseller (логин/создание товара) недоступен, покупатель получает
  внятную ошибку, деньги не списываются.
