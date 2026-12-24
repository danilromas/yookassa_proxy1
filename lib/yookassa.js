import fetch from "node-fetch";
import { randomUUID } from "node:crypto";

const { YOOKASSA_SHOP_ID, YOOKASSA_SECRET_KEY } = process.env;
// Можно переопределить только для локальных тестов.
const YOOKASSA_API = (process.env.YOOKASSA_API_BASE || "https://api.yookassa.ru/v3").replace(/\/$/, "");

export function isYookassaConfigured() {
  return Boolean(YOOKASSA_SHOP_ID && YOOKASSA_SECRET_KEY);
}

function authHeader() {
  return `Basic ${Buffer.from(`${YOOKASSA_SHOP_ID}:${YOOKASSA_SECRET_KEY}`).toString("base64")}`;
}

function materialSuffix(material) {
  if (material === "glass") return " (стеклянная)";
  if (material === "unbreakable") return " (небьющаяся)";
  return "";
}

/** Создаёт платёж в YooKassa для заказа из базы. */
export async function createYookassaPayment(order, returnUrl) {
  const items = Array.isArray(order.items) ? order.items : [];
  const phoneDigits = String(order.phone ?? "").replace(/\D/g, "");
  const response = await fetch(`${YOOKASSA_API}/payments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader(),
      "Idempotence-Key": randomUUID(),
    },
    body: JSON.stringify({
      amount: { value: Number(order.total).toFixed(2), currency: "RUB" },
      capture: true,
      description: `Заказ ${order.order_number} на antikdetstvo.ru`.substring(0, 128),
      confirmation: { type: "redirect", return_url: returnUrl },
      metadata: {
        orderId: order.id,
        orderNumber: order.order_number,
      },
      receipt: {
        customer: {
          ...(phoneDigits ? { phone: `+${phoneDigits}` } : {}),
          ...(order.email ? { email: order.email } : {}),
        },
        items: [
          ...items.map((item) => ({
            description: `${item.title}${materialSuffix(item.material)}`.substring(0, 128),
            quantity: item.quantity,
            amount: { value: Number(item.price).toFixed(2), currency: "RUB" },
            vat_code: 1,
          })),
          ...(Number(order.delivery_cost) > 0
            ? [
                {
                  description: "Доставка СДЭК до пункта выдачи",
                  quantity: 1,
                  amount: { value: Number(order.delivery_cost).toFixed(2), currency: "RUB" },
                  vat_code: 1,
                  payment_subject: "service",
                  payment_mode: "full_payment",
                },
              ]
            : []),
        ],
      },
    }),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const err = new Error("Failed to create payment in YooKassa");
    err.details = data;
    err.status = response.status;
    throw err;
  }
  return data;
}

/** Достаёт платёж из YooKassa — источник правды о статусе оплаты. */
export async function getYookassaPayment(paymentId) {
  const response = await fetch(
    `${YOOKASSA_API}/payments/${encodeURIComponent(paymentId)}`,
    { headers: { Authorization: authHeader() } }
  );
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const err = new Error("Failed to fetch payment from YooKassa");
    err.details = data;
    err.status = response.status;
    throw err;
  }
  return response.json();
}

export { materialSuffix };
