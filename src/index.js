/* =====================================================================
 * SellAuth  <->  Digiseller (plati.market) bridge for Cloudflare Workers
 *
 * Digiseller acts as the payment processor: the buyer pays on Digiseller's
 * own checkout (plati.market) with all of its native payment methods, and
 * the goods are delivered by SellAuth.
 *
 * Flow
 *   1. SellAuth "Redirect to URL" sends the buyer to
 *        GET /start?invoice={id}&ref={unique_id}&amount={price}&currency={currency}&email={email}
 *      The amount/currency in that URL are buyer-editable and are NOT trusted:
 *      the Worker reads the invoice from the SellAuth API by id.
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
const BUILD = "2026-11-28.1";

const DEFAULT_DIGISELLER_API = "https://api.digiseller.ru";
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
  const productId = j?.id ?? j?.product_id ?? j?.Id;
  if (!productId) {
    console.log("Unexpected Digiseller create response", JSON.stringify(j).slice(0, 400));
    throw new Error("Digiseller product create: no product id");
  }
  await digiseller(env, "POST", "/api/product/content/add/text", token, {
    product_id: Number(productId),
    content: [
      { locale: "ru-RU", value: `Заказ ${invoiceId} оплачен. Товар выдан в магазине.` + (email ? ` ${email}` : "") },
      { locale: "en-US", value: `Order ${invoiceId} is paid. Goods are delivered in the shop.` + (email ? ` ${email}` : "") },
    ],
  });
  return Number(productId);
}

// Looks up a completed (non-refund) sale of exactly this product. Normally
// there is exactly one; if several, the highest-paid one is the candidate.
async function findSale(env, token, productId, since) {
  const body = {
    product_ids: [Number(productId)],
    date_start: new Date(since - 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " "),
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

// Delivery: verify a completed sale of this product for at least the expected
// amount, then mark the SellAuth invoice paid. Idempotent.
async function settle(env, invoiceId) {
  const rec = (await env.STATE.get(`inv:${invoiceId}`, "json")) ?? {};
  if (rec.delivered) return { ok: true, reason: "already delivered" };
  if (!rec.product_id) return { ok: false, reason: "no product" };

  const token = await digisellerToken(env);
  const sale = await findSale(env, token, rec.product_id, rec.created ?? Date.now());
  if (!sale) {
    rec.status = "waiting";
    await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
    return { ok: true, reason: "waiting for payment" };
  }
  const paid = Number(sale.amount_in);
  const saleCur = String(sale.amount_currency ?? "").toUpperCase();
  if (!isFinite(paid) || paid + 1e-9 < Number(rec.amount) || saleCur !== String(rec.currency ?? "").toUpperCase()) {
    console.log("MISMATCH", invoiceId, "expected", rec.amount, rec.currency, "Digiseller", JSON.stringify({ amount_in: sale.amount_in, amount_currency: saleCur, invoice_id: sale.invoice_id }));
    rec.status = "mismatch";
    await env.STATE.put(`inv:${invoiceId}`, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 30 });
    return { ok: false, reason: "mismatch" };
  }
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
  return { ok: true, reason: "delivered" };
}

// GET|POST /digiseller/notify -- Digiseller "Уведомления о продаже" URL.
// The exact placeholder set Digiseller substitutes is configurable in its
// dashboard, so this endpoint accepts anything, recognises our product by
// any parameter value (id_d/product_id or a value that maps to an invoice),
// and re-checks the sale itself. Unknown calls are acknowledged with 200.
async function handleNotify(env, request) {
  let params = new URL(request.url).searchParams;
  if (request.method === "POST") {
    try {
      const form = await request.formData();
      for (const [k, v] of form.entries()) params.append(k, String(v));
    } catch { /* not a form */ }
  }
  console.log("notify params:", [...params.entries()].map(([k, v]) => `${k}=${v}`).join(", ").slice(0, 300));
  let productId = null;
  for (const name of ["id_d", "product_id", "product", "goods_id"]) {
    const v = params.get(name);
    if (v && /^\d+$/.test(v)) { productId = Number(v); break; }
  }
  if (!productId) {
    // fall back: any parameter value that maps to a known product
    for (const [, v] of params.entries()) {
      if (/^\d+$/.test(v) && (await env.STATE.get(`prod:${v}`))) { productId = Number(v); break; }
    }
  }
  if (!productId) { console.log("notify: no recognisable product"); return text("OK", 200); }
  const invoiceId = await env.STATE.get(`prod:${productId}`);
  if (!invoiceId) { console.log("notify: unknown product", productId); return text("OK", 200); }
  try {
    const r = await settle(env, invoiceId);
    console.log("notify result", productId, "->", invoiceId, JSON.stringify(r));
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
  async scheduled(_event, env, ctx) {
    if (missingConfig(env).length) return;
    const list = await env.STATE.list({ prefix: "pending:", limit: 50 });
    for (const k of list.keys) {
      const invoiceId = k.name.slice("pending:".length);
      ctx.waitUntil((async () => {
        const rec = await env.STATE.get(`inv:${invoiceId}`, "json");
        if (rec?.product_id) await settle(env, invoiceId);
      })().catch((e) => console.log("cron settle failed", k.name, String(e))));
    }
  },
};
