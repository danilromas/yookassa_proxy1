import fetch from "node-fetch";
import { withSchema } from "./schema.js";

/**
 * Интеграция с API СДЭК v2 (https://api-docs.cdek.ru).
 *
 * Переменные окружения:
 *   CDEK_CLIENT_ID, CDEK_CLIENT_SECRET — ключи интеграции из личного кабинета СДЭК;
 *   CDEK_SHIPMENT_POINT — код пункта СДЭК, куда магазин сдаёт посылки (например SAM32);
 *   CDEK_TARIFF_CODE    — тариф, по умолчанию 136 «Посылка склад–склад»;
 *   CDEK_ITEM_WEIGHT_G  — вес одной игрушки, граммы (по умолчанию 200);
 *   CDEK_SET_WEIGHT_G   — вес подарочного набора, граммы (по умолчанию 1500);
 *   CDEK_BOX_WEIGHT_G   — вес коробки и наполнителя, граммы (по умолчанию 200);
 *   CDEK_BOX_M / CDEK_BOX_L / CDEK_BOX_10KG — размеры коробок ДхШхВ в см
 *     (по умолчанию 31x25x15, 31x25x38, 40x35x28).
 *
 * Правила упаковки магазина: 1–2 игрушки — коробка M, 3–5 — L, 6 и больше — «10 кг».
 * Подарочный набор (6 игрушек в своей коробке) занимает место трёх игрушек:
 * один набор — L, два набора — «10 кг».
 *   CDEK_API_BASE       — только для тестов (https://api.edu.cdek.ru/v2).
 */

const API = (process.env.CDEK_API_BASE || "https://api.cdek.ru/v2").replace(/\/$/, "");
const CLIENT_ID = process.env.CDEK_CLIENT_ID || "";
const CLIENT_SECRET = process.env.CDEK_CLIENT_SECRET || "";
export const SHIPMENT_POINT = (process.env.CDEK_SHIPMENT_POINT || "").trim().toUpperCase();
export const TARIFF_CODE = Number(process.env.CDEK_TARIFF_CODE) || 136;
const ITEM_WEIGHT_G = Number(process.env.CDEK_ITEM_WEIGHT_G) || 200;
const SET_WEIGHT_G = Number(process.env.CDEK_SET_WEIGHT_G) || 1500;
const BOX_WEIGHT_G = Number(process.env.CDEK_BOX_WEIGHT_G) || 200;
/** Сколько «мест» в коробке занимает подарочный набор. */
const SET_UNITS = 3;

function parseSize(value, fallback) {
  const [length, width, height] = String(value || fallback)
    .split(/[xх*\/]/i)
    .map((v) => Math.max(1, Math.round(Number(v) || 0)));
  return { length, width, height };
}

const BOXES = [
  { name: "M", maxUnits: 2, ...parseSize(process.env.CDEK_BOX_M, "31x25x15") },
  { name: "L", maxUnits: 5, ...parseSize(process.env.CDEK_BOX_L, "31x25x38") },
  { name: "10 кг", maxUnits: Infinity, ...parseSize(process.env.CDEK_BOX_10KG, "40x35x28") },
];

export function isCdekConfigured() {
  return Boolean(CLIENT_ID && CLIENT_SECRET && SHIPMENT_POINT);
}

class CdekError extends Error {
  constructor(message, status, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Текст ошибки СДЭК для людей: берём первое сообщение из ответа. */
export function cdekErrorText(err) {
  const errors = err?.details?.errors || err?.details?.requests?.[0]?.errors;
  if (Array.isArray(errors) && errors.length) {
    return errors.map((e) => e.message || e.code).filter(Boolean).join("; ");
  }
  return err?.message || "Ошибка СДЭК";
}

let tokenCache = { value: "", expiresAt: 0 };

async function getToken() {
  if (tokenCache.value && Date.now() < tokenCache.expiresAt) return tokenCache.value;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
  });
  const response = await fetch(`${API}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.access_token) {
    throw new CdekError("Не удалось авторизоваться в СДЭК", 502, data);
  }
  // Обновляем токен за минуту до истечения.
  tokenCache = {
    value: data.access_token,
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in) - 60) * 1000,
  };
  return tokenCache.value;
}

async function cdekRequest(path, { method = "GET", json, raw = false } = {}) {
  const token = await getToken();
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(json ? { "Content-Type": "application/json" } : {}),
    },
    body: json ? JSON.stringify(json) : undefined,
  });
  if (raw) {
    if (!response.ok) throw new CdekError("Ошибка СДЭК", 502, await response.json().catch(() => null));
    return response;
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) tokenCache = { value: "", expiresAt: 0 };
    throw new CdekError("Ошибка СДЭК", response.status >= 500 ? 502 : 400, data);
  }
  return data;
}

// ---------- Справочники ----------

const cache = new Map();
async function cached(key, ttlMs, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.value;
  const value = await loader();
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}

export async function suggestCities(query) {
  const q = String(query ?? "").trim().slice(0, 60);
  if (q.length < 2) return [];
  return cached(`city:${q.toLowerCase()}`, 6 * 3600 * 1000, async () => {
    const rows = await cdekRequest(
      `/location/suggest/cities?country_code=RU&name=${encodeURIComponent(q)}`
    );
    return (Array.isArray(rows) ? rows : []).slice(0, 10).map((r) => ({
      code: r.code,
      name: r.full_name,
    }));
  });
}

function pointToDto(p) {
  return {
    code: p.code,
    name: p.name,
    address: p.location?.address || "",
    addressFull: p.location?.address_full || "",
    city: p.location?.city || "",
    cityCode: p.location?.city_code ?? null,
    workTime: p.work_time || "",
    note: p.address_comment || p.note || "",
    lat: p.location?.latitude ?? null,
    lon: p.location?.longitude ?? null,
  };
}

/** Пункты выдачи СДЭК в городе (только ПВЗ, которые выдают посылки). */
export async function listPoints(cityCode) {
  const code = Math.floor(Number(cityCode));
  if (!Number.isFinite(code) || code <= 0) return [];
  return cached(`points:${code}`, 3600 * 1000, async () => {
    const rows = await cdekRequest(`/deliverypoints?city_code=${code}&type=PVZ&is_handout=true&country_code=RU`);
    return (Array.isArray(rows) ? rows : [])
      .map(pointToDto)
      .sort((a, b) => a.address.localeCompare(b.address, "ru"));
  });
}

export async function getPoint(pointCode) {
  const code = String(pointCode ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,20}$/.test(code)) return null;
  return cached(`point:${code}`, 3600 * 1000, async () => {
    const rows = await cdekRequest(`/deliverypoints?code=${encodeURIComponent(code)}`);
    const p = Array.isArray(rows) ? rows[0] : null;
    return p ? pointToDto(p) : null;
  });
}

let originCity = null;
async function getOriginCityCode() {
  if (originCity) return originCity;
  const point = await getPoint(SHIPMENT_POINT);
  if (!point?.cityCode) throw new CdekError(`Пункт отправки ${SHIPMENT_POINT} не найден в СДЭК`, 500);
  originCity = point.cityCode;
  return originCity;
}

// ---------- Расчёт ----------

/** Вес одной позиции заказа (за штуку), граммы. */
function unitWeight(item) {
  return item?.giftSet ? SET_WEIGHT_G : ITEM_WEIGHT_G;
}

/** Подбирает коробку по правилам магазина (см. шапку файла). */
export function packageFor(items) {
  let units = 0;
  let weight = BOX_WEIGHT_G;
  for (const item of items) {
    const quantity = Math.max(1, Number(item?.quantity) || 1);
    units += (item?.giftSet ? SET_UNITS : 1) * quantity;
    weight += unitWeight(item) * quantity;
  }
  const box = BOXES.find((b) => units <= b.maxUnits) ?? BOXES[BOXES.length - 1];
  return { weight, length: box.length, width: box.width, height: box.height, box: box.name };
}

/** Посылка в формате API СДЭК (без служебного поля box). */
function cdekPackage(items) {
  const { box: _box, ...pkg } = packageFor(items);
  return pkg;
}

/**
 * Стоимость доставки до пункта выдачи с учётом страховки на сумму товаров.
 * Возвращает цену в рублях (округлено вверх) и срок в днях.
 */
export async function calculateDelivery({ pointCode, items, declaredValue }) {
  const point = await getPoint(pointCode);
  if (!point) throw new CdekError("Пункт выдачи СДЭК не найден — выберите другой", 400);
  const fromCode = await getOriginCityCode();
  const pkg = cdekPackage(items);
  const value = Math.max(0, Math.round(Number(declaredValue) || 0));
  const key = `calc:${fromCode}:${point.cityCode}:${pkg.weight}:${pkg.length}x${pkg.width}x${pkg.height}:${value}`;
  const data = await cached(key, 30 * 60 * 1000, () =>
    cdekRequest("/calculator/tariff", {
      method: "POST",
      json: {
        tariff_code: TARIFF_CODE,
        from_location: { code: fromCode },
        to_location: { code: point.cityCode },
        services: value > 0 ? [{ code: "INSURANCE", parameter: String(value) }] : [],
        packages: [pkg],
      },
    })
  );
  const sum = Number(data?.total_sum ?? data?.delivery_sum);
  if (!Number.isFinite(sum) || sum <= 0) throw new CdekError("СДЭК не смог посчитать доставку в этот пункт", 400, data);
  return {
    price: Math.ceil(sum),
    periodMin: data.period_min ?? null,
    periodMax: data.period_max ?? null,
    point,
  };
}

// ---------- Отправления ----------

/** Создаёт заказ в СДЭК (тип «интернет-магазин»: товары уже оплачены на сайте). */
export async function createShipment(order, cdekInfo) {
  const items = Array.isArray(order.items) ? order.items : [];
  const pkg = cdekPackage(items);
  const data = await cdekRequest("/orders", {
    method: "POST",
    json: {
      type: 1,
      number: order.order_number,
      tariff_code: cdekInfo.tariffCode || TARIFF_CODE,
      comment: `Заказ ${order.order_number} с antikdetstvo.ru`,
      shipment_point: SHIPMENT_POINT,
      delivery_point: cdekInfo.pointCode,
      delivery_recipient_cost: { value: 0 },
      recipient: {
        name: order.full_name,
        email: order.email,
        phones: [{ number: `+${String(order.phone).replace(/\D/g, "")}` }],
      },
      packages: [
        {
          number: "1",
          ...pkg,
          items: items.map((i) => ({
            name: String(i.title).slice(0, 255),
            ware_key: String(i.id).slice(0, 50),
            payment: { value: 0 },
            cost: Number(i.price),
            weight: unitWeight(i),
            amount: Number(i.quantity) || 1,
          })),
        },
      ],
    },
  });
  const uuid = data?.entity?.uuid;
  if (!uuid) throw new CdekError("СДЭК не вернул номер отправления", 502, data);
  return uuid;
}

/** Текущее состояние отправления: номер СДЭК, статус, ошибки валидации. */
export async function getShipment(uuid) {
  const data = await cdekRequest(`/orders/${encodeURIComponent(uuid)}`);
  const entity = data?.entity ?? {};
  const statuses = (Array.isArray(entity.statuses) ? entity.statuses : [])
    .slice()
    .sort((a, b) => String(b.date_time ?? "").localeCompare(String(a.date_time ?? "")));
  const latest = statuses[0] ?? null;
  const request = Array.isArray(data?.requests) ? data.requests[0] : null;
  return {
    uuid,
    number: entity.cdek_number ? String(entity.cdek_number) : null,
    statusCode: latest?.code ?? null,
    statusName: latest?.name ?? null,
    requestState: request?.state ?? null,
    errors:
      request?.state === "INVALID" && Array.isArray(request.errors)
        ? request.errors.map((e) => e.message || e.code).filter(Boolean)
        : [],
  };
}

/** Накладная PDF: СДЭК формирует её асинхронно, поэтому ждём до ~10 секунд. */
export async function getWaybillPdf(uuid) {
  const created = await cdekRequest("/print/orders", {
    method: "POST",
    json: { orders: [{ order_uuid: uuid }], copy_count: 2 },
  });
  const printUuid = created?.entity?.uuid;
  if (!printUuid) throw new CdekError("СДЭК не начал формировать накладную", 502, created);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const info = await cdekRequest(`/print/orders/${printUuid}`);
    const url = info?.entity?.url;
    const state = info?.entity?.statuses?.[0]?.code;
    if (url) {
      const response = await cdekRequest(`/print/orders/${printUuid}.pdf`, { raw: true });
      return Buffer.from(await response.arrayBuffer());
    }
    if (state === "INVALID") throw new CdekError("СДЭК не смог сформировать накладную", 502, info);
  }
  throw new CdekError("Накладная ещё формируется — попробуйте через минуту", 504);
}

// ---------- Вебхук статусов ----------

/** Адрес, на который СДЭК шлёт смены статусов: PUBLIC_API_URL или домен проекта на Vercel. */
export function cdekWebhookUrl() {
  const base = String(
    process.env.PUBLIC_API_URL ||
      (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "")
  ).replace(/\/$/, "");
  if (!/^https:\/\//.test(base) || /localhost|127\.0\.0\.1/.test(base)) return null;
  return `${base}/cdek-webhook`;
}

let webhookPromise = null;

/**
 * Подписывает аккаунт СДЭК на смены статусов отправлений (один раз за запуск сервера).
 * Повторная подписка того же типа у СДЭК просто перезаписывает адрес. Ошибки не роняют заказ:
 * статус всегда можно обновить кнопкой в админке.
 */
export function ensureCdekWebhook() {
  const url = cdekWebhookUrl();
  if (!isCdekConfigured() || !url) return Promise.resolve(false);
  if (!webhookPromise) {
    webhookPromise = cdekRequest("/webhooks", { method: "POST", json: { type: "ORDER_STATUS", url } })
      .then(() => true)
      .catch((err) => {
        webhookPromise = null;
        console.error("CDEK webhook subscribe error:", err.details ?? err);
        return false;
      });
  }
  return webhookPromise;
}

// ---------- Маршруты для сайта ----------

export function registerCdekRoutes(app) {
  app.get("/api/cdek/config", (_req, res) => {
    res.json({ enabled: isCdekConfigured() });
  });

  app.get("/api/cdek/cities", async (req, res) => {
    if (!isCdekConfigured()) return res.status(503).json({ error: "СДЭК не настроен" });
    try {
      return res.json(await suggestCities(req.query.q));
    } catch (err) {
      console.error("CDEK cities error:", err.details ?? err);
      return res.status(502).json({ error: "СДЭК не отвечает, попробуйте ещё раз" });
    }
  });

  app.get("/api/cdek/points", async (req, res) => {
    if (!isCdekConfigured()) return res.status(503).json({ error: "СДЭК не настроен" });
    try {
      return res.json(await listPoints(req.query.cityCode));
    } catch (err) {
      console.error("CDEK points error:", err.details ?? err);
      return res.status(502).json({ error: "Не удалось загрузить пункты выдачи СДЭК" });
    }
  });

  /** Предварительный расчёт для страницы оформления. Цены товаров берём из базы. */
  app.post("/api/cdek/calc", withSchema, async (req, res) => {
    if (!isCdekConfigured()) return res.status(503).json({ error: "СДЭК не настроен" });
    try {
      const { sql } = await import("../products-db.js");
      const cart = Array.isArray(req.body?.items) ? req.body.items.slice(0, 50) : [];
      if (!cart.length) return res.status(400).json({ error: "Корзина пуста" });
      const items = [];
      let declared = 0;
      for (const entry of cart) {
        const id = String(entry?.productId ?? entry?.product?.id ?? "");
        const quantity = Math.max(1, Math.min(99, Math.floor(Number(entry?.quantity) || 1)));
        const [row] = id ? await sql`SELECT price, is_gift_set FROM products WHERE id = ${id}` : [];
        if (!row) continue;
        items.push({ quantity, giftSet: Boolean(row.is_gift_set) });
        declared += Number(row.price) * quantity;
      }
      if (!items.length) return res.status(400).json({ error: "Корзина пуста" });
      const result = await calculateDelivery({ pointCode: req.body?.pointCode, items, declaredValue: declared });
      return res.json({ price: result.price, periodMin: result.periodMin, periodMax: result.periodMax });
    } catch (err) {
      if (err instanceof CdekError && err.status === 400) return res.status(400).json({ error: err.message });
      console.error("CDEK calc error:", err.details ?? err);
      return res.status(502).json({ error: "Не удалось рассчитать доставку СДЭК" });
    }
  });

}

export { CdekError };
