import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const env = { DIGISELLER_SELLER_ID: "8531", DIGISELLER_API_KEY: "dk", DIGISELLER_CATEGORY_ID: "1234",
  SELLAUTH_API_KEY: "sa", SELLAUTH_SHOP_ID: "42", SELLAUTH_SHOP_URL: "https://shop.mysellauth.com/" };

const kv = new Map();
env.STATE = { get: async (k, t) => (kv.has(k) ? (t === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
  put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k),
  list: async ({ prefix }) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }) };

// 1. configuration self-check
const bare = { STATE: env.STATE };
let rr = await worker.fetch(new Request("https://w.example/"), bare);
assert.equal(rr.status, 503);
const body0 = await rr.text();
assert.ok(body0.includes("DIGISELLER_SELLER_ID") && body0.includes("SELLAUTH_API_KEY") && body0.includes("DIGISELLER_CATEGORY_ID"));
const badCat = { ...env, DIGISELLER_CATEGORY_ID: "abc" };
assert.equal((await worker.fetch(new Request("https://w.example/"), badCat)).status, 503);
const ph = { ...env, DIGISELLER_API_KEY: "your-digiseller-api-key" };
assert.equal((await worker.fetch(new Request("https://w.example/"), ph)).status, 503);
rr = await worker.fetch(new Request("https://w.example/"), env);
assert.equal(rr.status, 200); assert.match(await rr.text(), /build 2026-11-28\.1/);
console.log("ok  setup self-check (missing names listed, placeholders and non-numeric category rejected)");

// 2. mocks
const calls = []; const proc = [];
const invoices = {
  7:  { id: 7,  price: "500.00", currency: "RUB", email: "b@x.io", status: "pending" },
  8:  { id: 8,  price: "9.99",   currency: "USD", email: "b@x.io", status: "pending" },
  9:  { id: 9,  price: "5" },                                  // no currency
  13: { id: 13, price: "1.00",  currency: "RUB", status: "cancelled" },
  14: { id: 14, price: "2.00",  currency: "RUB", status: "completed" },
  15: { id: 15, price: "10.00", currency: "RUB", email: "b@x.io", status: "pending" },
  70020: { id: 70020, price: "500.00", currency: "RUB", email: "b@x.io", status: "pending" },
};
const products = {};           // productId -> {}
let productSeq = 0;
const sales = [];              // completed sale rows {product_id, amount_in, amount_currency, returned}
let tokenSeq = 0;
let apiloginFails = 0;
globalThis.fetch = async (url, opt = {}) => {
  url = String(url);
  calls.push([opt.method || "GET", url, opt.body ? String(opt.body).slice(0, 200) : ""]);
  const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s });
  const u = new URL(url);
  if (url.includes("api.sellauth.com")) {
    const m = url.match(/\/invoices\/(\d+)(\/process)?/);
    if (m[2]) { invoices[m[1]].status = "completed"; proc.push(m[1]); return j({ ok: true }); }
    return j({ data: invoices[m[1]] });
  }
  if (u.pathname === "/api/apilogin") {
    const b = JSON.parse(opt.body);
    assert.equal(b.seller_id, Number(env.DIGISELLER_SELLER_ID));
    const expect = createHash("sha256").update(env.DIGISELLER_API_KEY + b.timestamp).digest("hex");
    if (apiloginFails > 0) { apiloginFails--; return j({ retval: 8, desc: "bad sign" }, 200); }
    assert.equal(b.sign, expect, "apilogin signature = sha256(api_key + timestamp)");
    return j({ retval: 0, token: "tok-" + (++tokenSeq), valid_thru: new Date(Date.now() + 86400000).toISOString() });
  }
  if (u.pathname === "/api/product/create/arbitrary") {
    assert.equal(u.searchParams.get("token"), "tok-" + tokenSeq);
    const b = JSON.parse(opt.body);
    assert.equal(b.content_type, "Text");
    assert.equal(b.categories[0].category_id, 1234);
    const id = 9000 + ++productSeq;
    products[id] = { price: b.price.price, currency: b.price.currency, name: b.name[0].value };
    return j({ retval: 0, id });
  }
  if (u.pathname === "/api/product/content/add/text") {
    const b = JSON.parse(opt.body);
    assert.equal(Number(b.product_id), 9000 + productSeq);
    return j({ retval: 0 });
  }
  if (u.pathname === "/api/seller-sells/v2") {
    const b = JSON.parse(opt.body);
    const rows = sales.filter((r) => b.product_ids.includes(r.product_id));
    return j({ retval: 0, rows, total_rows: rows.length });
  }
  throw new Error("unexpected " + url);
};
const start = (qs) => worker.fetch(new Request("https://w.example/start?" + qs), env);
const nStarts = () => calls.filter((c) => c[1].includes("/api/product/create/arbitrary")).length;
const nProc = (id) => proc.filter((x) => x === String(id)).length;

// 3. start: RUB invoice -> product created with exact price, checkout form rendered
let r = await start("invoice=7&ref=abc123&amount=0.01&currency=USD&email=x@y.z");
assert.equal(r.status, 200);
assert.match(r.headers.get("content-type") || "", /text\/html/);
const html = await r.text();
assert.match(html, /action="https:\/\/oplata\.info\/asp2\/pay\.asp"/);
assert.match(html, /name="id_d" value="9001"/);
assert.match(html, /name="typecurr" value="RUB"/);
assert.match(html, /name="failpage" value="https:\/\/shop\.mysellauth\.com\/checkout\/abc123"/);
assert.equal(products[9001].price, 500); assert.equal(products[9001].currency, "RUB");  // SellAuth amount, not URL
assert.equal(products[9001].name, "Оплата заказа 7");
assert.equal(await env.STATE.get("prod:9001"), "7");
// repeat -> re-renders the SAME product's form, no second product
r = await start("invoice=7&ref=abc123");
const h2 = await r.text();
assert.match(h2, /value="9001"/); assert.equal(nStarts(), 1);
console.log("ok  start (invoice amount, per-order product, auto-submit checkout form, no duplicate product)");

// 4. bad invoice cases -> never reach Digiseller
r = await start("invoice=9&ref=z"); assert.equal(r.status, 502);
r = await start("invoice=13&ref=old1");
assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "https://shop.mysellauth.com/checkout/old1");
r = await start("invoice=14&ref=done1"); assert.equal(r.headers.get("location"), "https://shop.mysellauth.com/checkout/done1");
assert.equal(nStarts(), 1);
console.log("ok  unreadable/cancelled/completed invoices never create a product");

// 5. apilogin failure -> 502 to buyer, no product (token cache dropped first)
kv.delete("dg:token");
apiloginFails = 1;
r = await start("invoice=8&ref=u1");
assert.equal(r.status, 502);
assert.match(await r.text(), /Could not start payment/);
apiloginFails = 0;
// token recovers on the next attempt
r = await start("invoice=8&ref=u1");
assert.equal(r.status, 200);
assert.match(await r.text(), /value="9002"/);
console.log("ok  Digiseller login failure fails closed, recovers after");

// 6. no sale yet -> settle waits; cron retries
r = await start("invoice=15&ref=c1");
assert.equal(r.status, 200);
assert.match(await r.text(), /value="9003"/);
assert.equal(products[9003].currency, "RUB");
// cron with no sale -> still pending
let waits = []; await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits);
assert.equal(nProc(15), 0);
assert.equal(await env.STATE.get("pending:15"), "1");
console.log("ok  no sale yet -> waiting, cron re-checks");

// 7. sale appears -> delivered exactly once via notify + replay safe
sales.push({ product_id: 9003, amount_in: 10, amount_currency: "RUB", returned: 0, invoice_id: 555001 });
const notify = (qs, method = "GET") => worker.fetch(new Request("https://w.example/digiseller/notify" + qs, { method }), env);
r = await notify("?id_d=9003&unique_code=ABC&email=b%40x.io");
assert.equal(r.status, 200); assert.equal(nProc(15), 1);
r = await notify("?id_d=9003"); // replay
assert.equal(r.status, 200); assert.equal(nProc(15), 1);
// POST notify also works: invoice 8's existing USD product 9002
sales.push({ product_id: 9002, amount_in: 9.99, amount_currency: "USD", returned: 0, invoice_id: 555002 });
const fd = new FormData(); fd.append("id_d", "9002"); fd.append("code", "XYZ");
r = await worker.fetch(new Request("https://w.example/digiseller/notify", { method: "POST", body: fd }), env);
assert.equal(r.status, 200); assert.equal(nProc(8), 1);
console.log("ok  sale notification -> SellAuth marked paid exactly once (GET and POST)");

// 8. underpayment / refunds -> refused
r = await start("invoice=15&ref=c2");  // already delivered -> back to checkout
assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "https://shop.mysellauth.com/checkout/c1"); // stored return_url
// manufacture a pending invoice record directly
const invId = "70020";
await env.STATE.put(`inv:${invId}`, JSON.stringify({ product_id: 9004, amount: "500.00", currency: "RUB", delivered: false, created: Date.now() }), {});
await env.STATE.put(`prod:9004`, invId, {});
await env.STATE.put(`pending:${invId}`, "1", {});
sales.push({ product_id: 9004, amount_in: 400, amount_currency: "RUB", returned: 0, invoice_id: 555003 });
waits = []; await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits);
assert.equal(nProc(invId), 0);
assert.equal(await env.STATE.get("pending:" + invId), "1", "underpaid stays pending");
// refunded sale -> ignored
sales.push({ product_id: 9004, amount_in: 500, amount_currency: "RUB", returned: 1, invoice_id: 555004 });
waits = []; await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits);
assert.equal(nProc(invId), 0);
// proper sale -> delivered
sales.push({ product_id: 9004, amount_in: 500, amount_currency: "RUB", returned: 0, invoice_id: 555005 });
waits = []; await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits);
assert.equal(nProc(invId), 1);
console.log("ok  underpay and refunds never deliver; proper sale does");

// 9. notify with unknown product -> acknowledged, no crash
r = await notify("?id_d=123456");
assert.equal(r.status, 200);
r = await notify("?foo=bar");
assert.equal(r.status, 200);
console.log("ok  unknown notify params acknowledged");

// 10. cron delivers a missed notification end-to-end (fresh KV)
kv.clear(); proc.length = 0; calls.length = 0; productSeq = 0; sales.length = 0;
r = await start("invoice=7&ref=c3");
assert.equal(r.status, 200);
assert.match(await r.text(), /value="9001"/);
sales.push({ product_id: 9001, amount_in: 500, amount_currency: "RUB", returned: 0, invoice_id: 555010 });
waits = []; await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits);
assert.equal(nProc(7), 1);
console.log("ok  cron delivers when notification was missed");
