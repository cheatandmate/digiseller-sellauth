/* =====================================================================
 * SellAuth  <->  Digiseller (plati.market) bridge for Cloudflare Workers
 *
 * Digiseller acts as the payment processor: the buyer pays on Digiseller's
 * own checkout (plati.market) with all of its native payment methods, and
 * the goods are delivered by SellAuth.
 *
 * Flow
 *   1. SellAuth "Redirect to URL" sends the buyer to
 *        GET /start?invoice={id}&ref={unique_id}
 *      (amount/currency/email params may be present in the URL but are IGNORED:
 *      they are buyer-editable -- the Worker reads the invoice from the
 *      SellAuth API by id instead).
 *   2. The Worker (with a Digiseller API token: POST /api/apilogin,
 *      sign = SHA256(api_key + timestamp)) creates a one-off Digiseller product
 *      ("Оплата заказа <invoice>") priced exactly at the invoice amount in the
 *      invoice currency (RUB | USD | EUR), attaches a text placeholder content,
 *      and answers with an auto-submitting FORM POST to Digiseller's checkout:
 *        https://oplata.info/asp2/pay.asp  (id_d, typecurr, email, lang, failpage)
 *   3. The buyer pays on Digiseller's checkout. Digiseller can be configured to
 *      notify the Worker (Настройки > Уведомления о продаже, URL
 *      https://<worker>/digiseller/notify); any parameters are accepted, the
 *      Worker looks the sale up itself.
 *   4. Delivery: the Worker verifies a real completed sale of exactly that
 *      product (POST /api/seller-sells/v2?token=..., product_ids=[id_d]) for at
 *      least the expected amount, then marks the SellAuth invoice paid:
 *        GET /invoices/{id}/process?mark_as_paid=true
 *      SellAuth delivers the goods; the Digiseller product was just the till.
 *   5. Cron (every 5 min) re-checks pending payments in case the notification
 *      was lost.
 * ===================================================================== */

// ---- SellAuth invoice field mapping ---------------------------------
// Verified against a real SellAuth invoice: id, status ("pending" | "completed" |
// "cancelled"), price (string, e.g. "1.00"), currency, email, unique_id.
const INVOICE = {
  amount: (i) => i.price ?? i.total ?? i.amount ?? i.total_price,
  currency: (i) => i.currency,
  email: (i) => i.email ?? i.customer_email ?? i.customer?.email,
  status: (i) => i.status,
  doneStatuses: ["completed", "paid", "processed", "delivered"],
  deadStatuses: ["cancelled", "canceled"], // SellAuth cancels stale pending invoices itself
};
// ---------------------------------------------------------------------

// Shown on GET / so you can confirm which code is actually deployed.
const BUILD = "2026-11-30.2";

const DEFAULT_DIGISELLER_API = "https://api.digiseller.com"; // "main address" per docs; api.digiseller.ru also works
const DEFAULT_PAY_PAGE = "https://oplata.info/asp2/pay.asp";
const DEFAULT_SELLAUTH_BASE = "https://api.sellauth.com/v1";
const trimSlash = (u) => u.replace(/\/+$/, "");
const text = (body, status = 200, contentType = "text/plain; charset=utf-8") =>
  new Response(body, { status, headers: { "content-type": contentType } });
const validId = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(s);
const money = (n) => Number(n).toFixed(2);

const enc = new TextEncoder();
async function sha256hex(s) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ------------------------- Configuration self-check ------------------------ */

const REQUIRED = ["DIGISELLER_SELLER_ID", "DIGISELLER_API_KEY", "DIGISELLER_CATEGORY_ID", "SELLAUTH_API_KEY", "SELLAUTH_SHOP_ID"];
// Names only, never values. Template placeholders ("your-...") count as missing.
export function missingConfig(env) {
  const m = REQUIRED.filter((k) => !env[k] || /^your-/i.test(String(env[k]).trim()) || k === "DIGISELLER_CATEGORY_ID" && !/^\d+$/.test(String(env[k]).trim()));
  if (!env.STATE) m.push("STATE (KV binding)");
  return m;
}
const shopUrlIsPlaceholder = (env) => !env.SELLAUTH_SHOP_URL || /YOURSHOP/i.test(env.SELLAUTH_SHOP_URL);

/* ----------------------------- SellAuth ----------------------------- */

async function sellauth(env, path) {
  const res = await fetch(`${trimSlash(env.SELLAUTH_BASE_URL || DEFAULT_SELLAUTH_BASE)}/shops/${env.SELLAUTH_SHOP_ID}${path}`, {
    headers: { Authorization: `Bearer ${env.SELLAUTH_API_KEY}`, Accept: "application/json" },
  });
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch { /* not json */ }
  if (!res.ok) {
    console.log("sellauth error", path, res.status, raw.slice(0, 500));
    throw new Error(`SellAuth ${path} failed (${res.status})`);
  }
  return json;
}
const getInvoice = async (env, id) => {
  const j = await sellauth(env, `/invoices/${encodeURIComponent(id)}`);
  return j?.data ?? j;
};
const processInvoice = (env, id) =>
  sellauth(env, `/invoices/${encodeURIComponent(id)}/process?mark_as_paid=true`);

/* ----------------------------- Digiseller ----------------------------- */

async function digisellerToken(env) {
  const cached = await env.STATE.get("dg:token", "json");
  if (cached && Date.now() < cached.valid_thru - 5 * 60 * 1000) return cached.token;
  const timestamp = Date.now();
  const sign = await sha256hex(String(env.DIGISELLER_API_KEY) + timestamp);
  const res = await fetch(`${trimSlash(env.DIGISELLER_API_URL || DEFAULT_DIGISELLER_API)}/api/apilogin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ seller_id: Number(env.DIGISELLER_SELLER_ID), timestamp, sign }),
  });
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch { /* not json */ }
  if (!res.ok || !json || json.retval !== 0 || !json.token) {
    console.log("digiseller apilogin failed", res.status, raw.slice(0, 300));
    throw new Error(`Digiseller apilogin failed (${res.status}${json ? " retval=" + json.retval : ""})`);
  }
  // valid_thru is UTC ISO; fall back to 23h if absent/unparseable.
  const thru = Date.parse(json.valid_thru);
  await env.STATE.put("dg:token", JSON.stringify({
    token: json.token,
    valid_thru: isFinite(thru) ? thru : Date.now() + 23 * 60 * 60 * 1000,
  }), { expirationTtl: 60 * 60 * 24 });
  return json.token;
}

async function digiseller(env, method, path, token, body) {
  const url = new URL(trimSlash(env.DIGISELLER_API_URL || DEFAULT_DIGISELLER_API) + path);
  if (token) url.searchParams.set("token", token);
  const res = await fetch(url, {
    method,
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch { /* not json */ }
  if (!res.ok || !json || (json.retval !== undefined && json.retval !== 0)) {
    console.log("digiseller error", method, path, res.status, raw.slice(0, 400));
    const err = new Error(`Digiseller ${path} failed (${res.status}${json && json.retval !== undefined ? " retval=" + json.retval : ""})`);
    err.status = res.status;
    err.retval = json?.retval;
    throw err;
  }
  return json;
}

// Creates a one-off product priced exactly at the invoice amount. The product
// is the "till": the buyer pays for it on Digiseller's checkout with any of the
// marketplace's native payment methods.
async function createOrderProduct(env, token, invoiceId, amount, currency, email) {
  const body = {
    content_type: "Text",
    categories: [{ owner: 0, category_id: Number(env.DIGISELLER_CATEGORY_ID) }],
    name: [
      { locale: "ru-RU", value: `Оплата заказа ${invoiceId}` },
      { locale: "en-US", value: `Order ${invoiceId} payment` },
    ],
    description: [
      { locale: "ru-RU", value: `Оплата заказа ${invoiceId}. Товар выдаётся в магазине после оплаты.` },
      { locale: "en-US", value: `Payment for order ${invoiceId}. Goods are delivered in the shop after payment.` },
    ],
    price: { price: Number(amount), currency },
    enabled: true,
  };
  const j = await digiseller(env, "POST", "/api/product/create/arbitrary", token, body);
  // Real response shape: {"retval":0,"errors":null,"content":{"product_id":6461345}}
  const productId = j?.content?.product_id ?? j?.id ?? j?.product_id ?? j?.Id;
  if (!productId) {
    console.log("Unexpected Digiseller create response", JSON.stringify(j).slice(0, 400));
    throw new Error("Digiseller product create: no product id");
  }
  // Universal goods hold exactly ONE content item. A freshly created product
  // usually has none (ADD works); if the slot already exists, Digiseller
  // returns product-6 ("only one content") -- then we take the content_id from
  // the product data and UPDATE by it (update/text resolves product_id as a
  // content id, which never matches -- that is why content_id is required).
  // Content failure is NEVER fatal: it is only the placeholder Digiseller
  // hands the buyer; the real goods are delivered by SellAuth.
  const contentText =
    `Заказ ${invoiceId} оплачен. Товар выдан в магазине после оплаты.` +
    (email ? ` Копия отправлена на ${email}.` : "") +
    ` / Order ${invoiceId} is paid. The goods are delivered in the shop.`;
  try {
    await digiseller(env, "POST", "/api/product/content/add/text", token, {
      product_id: Number(productId),
      content: [{ value: contentText }],
    });
  } catch (e) {
    let contentId = null;
    try {
      const data = await digiseller(env, "GET", `/api/products/${Number(productId)}/data`, token);
      contentId = findContentId(data);
    } catch { /* product data unavailable */ }
    if (contentId) {
      await digiseller(env, "POST", "/api/product/content/update/text", token, {
        value: contentText,
        content_id: Number(contentId),
      });
    } else {
      console.log("WARN: placeholder content not set for product", productId, "(buyer receives an empty item; goods are delivered by SellAuth)");
    }
  }
  return Number(productId);
}

// Deep-search a JSON tree for a numeric id under a content-ish key.
function findContentId(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (const v of obj) { const r = findContentId(v); if (r != null) return r; }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (/content.*id|^id_v$|^content_id$|contentid/i.test(k) && /^\d+$/.test(String(v))) return Number(v);
    if (typeof v === "object") { const r = findContentId(v); if (r != null) return r; }
  }
  return null;
}

// Looks up a completed (non-refund) sale of exactly this product. Normally
// there is exactly one; if several, the highest-paid one is the candidate.
async function findSale(env, token, productId, since) {
  const body = {
    product_ids: [Number(productId)],
    date_start: new Date(since - 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " "),
    date_finish: new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " "),
    returned: 0,
    rows: 50,
  };
  const j = await digiseller(env, "POST", "/api/seller-sells/v2", token, body);
  const rows = j?.rows ?? j?.Rows ?? [];
  let best = null;
  for (const row of Array.isArray(rows) ? rows : (rows.row ?? [])) {
    const r = Array.isArray(row) ? row[0] : row;
    if (Number(r?.product_id) !== Number(productId)) continue;
    if (Number(r?.returned) !== 0) continue;
    if (!best || Number(r?.amount_in) > Number(best.amount_in)) best = r;
  }
  return best;
}

/* ------------------------------ Routes ------------------------------ */

const htmlEscape = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// GET /start?invoice=&ref=...  ->  auto-submitting form to Digiseller checkout
async function handleStart(env, request) {
  const q = new URL(request.url).searchParams;
  const invoiceId = q.get("invoice");
  const ref = q.get("ref");
  if (!validId(invoiceId)) return text("Bad invoice id", 400);

  const back = validId(ref) && env.SELLAUTH_SHOP_URL
    ? `${env.SELLAUTH_SHOP_URL.replace(/\/$/, "")}/checkout/${ref}`
    : new URL(request.url).origin;

  // Existing payment for this invoice? Re-render its checkout form (a product
  // is priced once and never changes) or return if already delivered.
  const existing = await env.STATE.get(`inv:${invoiceId}`, "json");
  if (existing?.delivered) return Response.redirect(existing.return_url || back, 302);
  if (existing?.product_id) {
    try {
      await settle(env, invoiceId); // deliver if paid in the meantime
    } catch (e) { console.log("reuse check failed", invoiceId, String(e)); }
    const rec = await env.STATE.get(`inv:${invoiceId}`, "json");
    if (rec?.delivered) return Response.redirect(rec.return_url || back, 302);
    return checkoutPage(env, rec.product_id, rec.currency, rec.email, back);
  }

  // Reservation: another in-flight /start for the same invoice may be creating
  // the product right now (double-click race). Never create a second till.
  if (existing && !existing.product_id && Date.now() - (existing.creating ?? 0) < 60 * 1000) {
    console.log("start: creation in flight for", invoiceId, "- asking the client to retry");
    return retryPage(back);
  }
  await env.STATE.put(`inv:${invoiceId}`, JSON.stringify({ creating: Date.now() }), { expirationTtl: 60 * 60 * 24 });

  // Amount and currency come from SellAuth, never from the URL.
  const invoice = await getInvoice(env, invoiceId);
  const amountRaw = INVOICE.amount(invoice);
  const currency = String(INVOICE.currency(invoice) ?? "").toUpperCase();
  if (amountRaw == null || isNaN(Number(amountRaw)) || !["RUB", "USD", "EUR"].includes(currency)) {
    console.log("Could not read amount/currency from invoice. Keys:", Object.keys(invoice || {}).join(","));
    return text("Invoice could not be read.", 502);
  }
  const st = String(INVOICE.status(invoice) ?? "").toLowerCase();
  if (INVOICE.doneStatuses.includes(st) || INVOICE.deadStatuses.includes(st)) {
    console.log("invoice not payable, status:", st, invoiceId);
    return Response.redirect(back, 302); // SellAuth's checkout page shows the real state
  }

  const amount = money(Number(amountRaw) * (1 + Number(env.DIGISELLER_MARKUP_PCT || 0) / 100));
  const email = String(INVOICE.email(invoice) ?? q.get("email") ?? "");

  try {
    const token = await digisellerToken(env);
    const productId = await createOrderProduct(env, token, invoiceId, amount, currency, email);

    const rec = {
      product_id: productId,
      amount, currency,
      email,
      return_url: back,
      delivered: false,
      created: Date.now(),
    };
    await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
    await env.STATE.put(`prod:${productId}`, String(invoiceId), { expirationTtl: 60 * 60 * 24 * 30 });
    await env.STATE.put(`pending:${invoiceId}`, "1", { expirationTtl: 60 * 60 * 6 });
    console.log("order payment created", invoiceId, "product", productId, amount, currency);
    return checkoutPage(env, productId, currency, email, back);
  } catch (e) {
    // Creation failed: release the reservation so the buyer can retry at once.
    const cur = await env.STATE.get(`inv:${invoiceId}`, "json");
    if (cur?.creating && !cur.product_id) await env.STATE.delete(`inv:${invoiceId}`);
    throw e;
  }
}

// Retry page for a double-click race: another request is creating the till.
function retryPage(back) {
  return text(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="4"><title>Обработка…</title></head>
<body style="font-family:sans-serif;text-align:center;padding-top:3em">
<p>Заказ обрабатывается, обновление страницы… / Order is being processed, refreshing…</p>
<p><a href="${htmlEscape(back)}">← back</a></p>
</body></html>`, 200, "text/html; charset=utf-8");
}

// Auto-submitting form: the buyer lands straight on Digiseller's checkout with
// all its native payment methods.
function checkoutPage(env, productId, currency, email, back) {
  const esc = htmlEscape;
  const payPage = env.DIGISELLER_PAY_PAGE || DEFAULT_PAY_PAGE;
  return text(`<!doctype html><html><head><meta charset="utf-8"><title>Redirecting…</title></head>
<body style="font-family:sans-serif;text-align:center;padding-top:3em">
<p>Перенаправление на страницу оплаты… / Redirecting to the payment page…</p>
<form id="f" method="POST" action="${esc(payPage)}">
<input type="hidden" name="id_d" value="${esc(productId)}">
<input type="hidden" name="typecurr" value="${esc(currency)}">
<input type="hidden" name="email" value="${esc(email)}">
<input type="hidden" name="lang" value="ru-RU">
<input type="hidden" name="failpage" value="${esc(back)}">
</form>
<p><a href="${esc(back)}">← back</a></p>
<script>document.getElementById("f").submit()</script>
</body></html>`, 200, "text/html; charset=utf-8");
}

// Delivery: verify the order is really paid, then mark the SellAuth invoice
// paid. Idempotent.
// Primary check: GET /api/purchase/info/{id_i} for the Digiseller order number
// captured from the notification (invoice_state 3 = successful payment).
// Fallback (cron, before any notification arrived): seller-sells listing by
// product id. The product is one-off and priced by us at exactly the invoice
// amount, so ANY completed non-refund sale of it means the order is paid.
// Digiseller may charge in the buyer's currency (a USD 1.00 product can be paid
// as ~90 RUB), so mismatch is only when a sale in OUR currency is below the
// expected amount.
async function settle(env, invoiceId) {
  const rec = (await env.STATE.get(`inv:${invoiceId}`, "json")) ?? {};
  if (rec.delivered) return { ok: true, reason: "already delivered" };
  if (!rec.product_id) return { ok: false, reason: "no product" };

  const token = await digisellerToken(env);
  let sale = null;
  if (rec.dg_invoice_id) {
    try {
      const info = await digiseller(env, "GET", `/api/purchase/info/${encodeURIComponent(rec.dg_invoice_id)}`, token);
      const c = info?.content ?? {};
      // invoice_state: 1 awaiting, 2 declined, 3 paid, 4 expired, 5 refund
      if (Number(c.item_id) === Number(rec.product_id) && Number(c.invoice_state) === 3) {
        sale = { amount_in: c.amount, amount_currency: c.currency_type, invoice_id: rec.dg_invoice_id };
        console.log("purchase info", invoiceId, "->", JSON.stringify({ amount: c.amount, currency_type: c.currency_type, state: c.invoice_state }));
      } else {
        rec.status = "waiting";
        await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
        return { ok: true, reason: "waiting for payment" };
      }
    } catch (e) {
      console.log("purchase info failed, falling back to seller-sells:", invoiceId, String(e));
    }
  }
  if (!sale) sale = await findSale(env, token, rec.product_id, rec.created ?? Date.now());
  if (!sale) {
    rec.status = "waiting";
    await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
    return { ok: true, reason: "waiting for payment" };
  }
  const paid = Number(sale.amount_in);
  const saleCur = String(sale.amount_currency ?? "").toUpperCase();
  const sameCur = saleCur === String(rec.currency ?? "").toUpperCase();
  if (sameCur && isFinite(paid) && paid + 1e-9 < Number(rec.amount)) {
    console.log("MISMATCH", invoiceId, "expected", rec.amount, rec.currency, "Digiseller", JSON.stringify({ amount_in: sale.amount_in, amount_currency: saleCur, invoice_id: sale.invoice_id }));
    rec.status = "mismatch";
    await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
    return { ok: false, reason: "mismatch" };
  }
  if (!sameCur) console.log("sale currency differs from invoice currency (Digiseller converted), accepting:", invoiceId, saleCur, paid);
  // SellAuth is the source of truth for "already delivered" (survives KV lag and retries).
  const inv = await getInvoice(env, invoiceId);
  const st = String(INVOICE.status(inv) ?? "").toLowerCase();
  if (INVOICE.doneStatuses.includes(st)) {
    console.log("invoice already completed in SellAuth:", invoiceId);
  } else {
    try {
      await processInvoice(env, invoiceId);
    } catch (e) {
      console.log("ALERT: payment completed but SellAuth process failed", invoiceId, String(e));
      throw e; // caller returns 500 -> notification retries, cron retries for 6h
    }
    console.log("SellAuth invoice processed", invoiceId, "(digiseller sale", sale.invoice_id, ")");
  }
  rec.delivered = true;
  rec.status = "PAID";
  rec.sale_invoice_id = sale.invoice_id;
  await env.STATE.delete(`pending:${invoiceId}`);
  await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
  // Take the till product off sale (best effort: the API cannot delete
  // products, only disable them; failure is logged and harmless -- the goods
  // are already delivered and SellAuth would reject a re-process).
  try {
    await digiseller(env, "POST", "/api/product/edit/V2/status", token, {
      new_status: "disabled",
      products: [Number(rec.product_id)],
    });
    rec.disabled = true;
    await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
    console.log("product disabled after delivery:", rec.product_id);
  } catch (e) {
    console.log("WARN: could not disable product", rec.product_id, String(e));
  }
  return { ok: true, reason: "delivered" };
}

// GET|POST /digiseller/notify -- sale notifications from Digiseller.
// Two channels feed into it, and both are handled:
//   1. "Уведомления о продаже" (notify URL) -- any parameters are accepted;
//      the Worker recognises the order's product by any parameter value.
//   2. The unique-code redirect ("Проверка уникального кода: автоматическая") --
//      the buyer is sent here after payment with ?uniquecode=...; the code is
//      verified against Digiseller's API (GET /api/purchases/unique-code/{code}),
//      which yields the product id and the paid amount.
// Unknown calls are acknowledged with 200 (Digiseller retries on non-2xx anyway).
async function handleNotify(env, request) {
  let params = new URL(request.url).searchParams;
  if (request.method === "POST") {
    try {
      const form = await request.formData();
      for (const [k, v] of form.entries()) params.append(k, String(v));
    } catch { /* not a form */ }
  }
  console.log("notify params:", [...params.entries()].map(([k, v]) => `${k}=${v}`).join(", ").slice(0, 300));

  // Channel 2: unique code -> verify with Digiseller -> product + amount.
  const code = params.get("uniquecode") ?? params.get("unique_code") ?? params.get("code");
  if (code && validId(code)) {
    try {
      const token = await digisellerToken(env);
      const info = await digiseller(env, "GET", `/api/purchases/unique-code/${encodeURIComponent(code)}`, token);
      // Docs (api_general.asp#searchuniquecode): id_goods = paid product id,
      // inv = paid invoice number, amount = credited amount, type_curr = currency.
      const productId = info?.id_goods ?? info?.id_d ?? info?.product_id;
      console.log("unique code verified:", code, "->", JSON.stringify({ id_goods: productId, inv: info?.inv, amount: info?.amount, type_curr: info?.type_curr }).slice(0, 300));
      if (productId) {
        const invoiceId = await env.STATE.get(`prod:${productId}`);
        if (!invoiceId) { console.log("notify: unknown product", productId); return text("OK", 200); }
        if (info.inv && /^\d+$/.test(String(info.inv))) {
          const rec = (await env.STATE.get(`inv:${invoiceId}`, "json")) ?? {};
          if (!rec.dg_invoice_id) {
            rec.dg_invoice_id = String(info.inv);
            await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
          }
        }
        return await settleAndRespond(env, invoiceId);
      }
    } catch (e) {
      console.log("unique code check failed", String(e));
      return text("Error", 500); // Digiseller retries
    }
  }

  // Channel 1: notify URL parameters -> recognise the product directly.
  let productId = null;
  for (const name of ["id_d", "product_id", "product", "goods_id"]) {
    const v = params.get(name);
    if (v && /^\d+$/.test(v)) { productId = Number(v); break; }
  }
  if (!productId) {
    for (const [, v] of params.entries()) {
      if (/^\d+$/.test(v) && (await env.STATE.get(`prod:${v}`))) { productId = Number(v); break; }
    }
  }
  if (!productId) { console.log("notify: no recognisable product"); return text("OK", 200); }
  const invoiceId = await env.STATE.get(`prod:${productId}`);
  if (!invoiceId) { console.log("notify: unknown product", productId); return text("OK", 200); }
  // Remember the Digiseller order number: settle() verifies the sale through
  // GET /api/purchase/info/{id_i} with it.
  const idI = params.get("id_i") ?? params.get("invoice_id") ?? params.get("inv");
  if (idI && /^\d+$/.test(idI)) {
    const rec = (await env.STATE.get(`inv:${invoiceId}`, "json")) ?? {};
    if (!rec.dg_invoice_id) {
      rec.dg_invoice_id = idI;
      await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
    }
  }
  return await settleAndRespond(env, invoiceId);
}

async function settleAndRespond(env, invoiceId) {
  try {
    const r = await settle(env, invoiceId);
    console.log("notify result", invoiceId, JSON.stringify(r));
  } catch (e) {
    console.log("notify settle failed", invoiceId, String(e));
    return text("Error", 500); // Digiseller will retry the notification
  }
  return text("OK", 200);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (request.method === "GET" && pathname === "/") {
      const missing = missingConfig(env);
      if (missing.length) return text(`SellAuth x Digiseller bridge: setup incomplete.\nMissing: ${missing.join(", ")}\nAdd them in Cloudflare > Worker > Settings > Variables and Secrets (type: Secret).`, 503);
      if (shopUrlIsPlaceholder(env)) return text("SellAuth x Digiseller bridge: running, but SELLAUTH_SHOP_URL is not set (edit wrangler.toml).");
      return text(`SellAuth x Digiseller bridge is running. build ${BUILD}`);
    }
    if (request.method === "GET" && pathname === "/start") {
      if (missingConfig(env).length) { console.log("Not configured. Missing:", missingConfig(env).join(", ")); return text("Service is not configured yet.", 503); }
      try { return await handleStart(env, request); }
      catch (e) { console.log("start failed", String(e)); return text("Could not start payment.", 502); }
    }
    if (pathname === "/digiseller/notify" && (request.method === "GET" || request.method === "POST")) {
      try { return await handleNotify(env, request); }
      catch (e) { console.log("notify failed", String(e)); return text("Error", 500); }
    }
    return text("Not found", 404);
  },

  // Safety net: re-checks payments whose notification never arrived.
  // Digiseller rate-limits its API to 4 requests/minute, so the sweep runs
  // SEQUENTIALLY with a pause between orders and a per-run budget: whatever
  // does not fit waits for the next cron (pending entries live 6 hours).
  async scheduled(_event, env, ctx) {
    if (missingConfig(env).length) return;
    const list = await env.STATE.list({ prefix: "pending:", limit: 50 });
    const spacing = Number(env.CRON_SPACING_MS ?? 15000);
    let n = 0;
    for (const k of list.keys) {
      if (n >= 10) { console.log("cron: quota budget spent,", list.keys.length - n, "orders left for the next run"); break; }
      if (n > 0 && spacing > 0) await new Promise((r) => setTimeout(r, spacing));
      const invoiceId = k.name.slice("pending:".length);
      await (async () => {
        const rec = await env.STATE.get(`inv:${invoiceId}`, "json");
        if (rec?.product_id) await settle(env, invoiceId);
      })().catch((e) => console.log("cron settle failed", k.name, String(e)));
      n++;
    }
  },
};
