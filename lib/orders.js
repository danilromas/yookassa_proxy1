import { randomInt } from "node:crypto";
import { sql } from "../products-db.js";
import { withSchema } from "./schema.js";
import { requireAdmin, requireUser } from "./auth.js";
import { sendEmail, emailLayout, escapeHtml } from "./mailer.js";
import { sendTelegram } from "./telegram.js";
import {
  createYookassaPayment,
  getYookassaPayment,
  isYookassaConfigured,
  materialSuffix,
} from "./yookassa.js";
import {
  isCdekConfigured,
  calculateDelivery,
  createShipment,
  getShipment,
  getWaybillPdf,
  cdekErrorText,
  TARIFF_CODE,
} from "./cdek.js";

const SITE_URL = String(process.env.PUBLIC_SITE_URL || "https://antikdetstvo.ru").replace(/\/$/, "");
const RETURN_URL = process.env.PUBLIC_RETURN_URL || `${SITE_URL}/#/payment-result`;
const SHOP_EMAIL = process.env.ORDER_NOTIFY_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER || "";

export const DELIVERY_METHODS = {
  post: "Почта России",
  yandex: "Яндекс Доставка",
  cdek: "СДЭК",
};

export const ORDER_STATUSES = {
  pending_payment: "Ожидает оплаты",
  paid: "Оплачен",
  processing: "Собирается",
  shipped: "Отправлен",
  delivered: "Доставлен",
  cancelled: "Отменён",
};

function formatRub(value) {
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(Number(value) || 0)} ₽`;
}

function asObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function cdekToDto(value, admin) {
  const c = asObject(value);
  if (!c) return null;
  const dto = {
    pointCode: c.pointCode ?? null,
    pointName: c.pointName ?? null,
    pointAddress: c.pointAddress ?? null,
    city: c.city ?? null,
    periodMin: c.periodMin ?? null,
    periodMax: c.periodMax ?? null,
    number: c.number ?? null,
    statusName: c.statusName ?? null,
  };
  if (admin) {
    dto.uuid = c.uuid ?? null;
    dto.requestState = c.requestState ?? null;
    dto.errors = Array.isArray(c.errors) ? c.errors : [];
    dto.updatedAt = c.updatedAt ?? null;
  }
  return dto;
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function orderToDto(row, { admin = false } = {}) {
  if (!row) return null;
  const dto = {
    id: row.id,
    orderNumber: row.order_number,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    deliveryMethod: row.delivery_method,
    deliveryLabel: DELIVERY_METHODS[row.delivery_method] ?? row.delivery_method,
    address: row.address,
    addressLat: row.address_lat ?? null,
    addressLon: row.address_lon ?? null,
    comment: row.comment ?? null,
    items: asArray(row.items),
    total: Number(row.total) || 0,
    deliveryCost: Number(row.delivery_cost) || 0,
    itemsTotal: Math.round(((Number(row.total) || 0) - (Number(row.delivery_cost) || 0)) * 100) / 100,
    cdek: cdekToDto(row.cdek, admin),
    status: row.status,
    statusLabel: ORDER_STATUSES[row.status] ?? row.status,
    statusHistory: asArray(row.status_history),
    paymentStatus: row.payment_status ?? null,
    trackingNumber: row.tracking_number ?? null,
    paidAt: row.paid_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (admin) {
    dto.adminNote = row.admin_note ?? null;
    dto.userId = row.user_id ?? null;
    dto.paymentId = row.payment_id ?? null;
  }
  return dto;
}

function generateOrderNumber() {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `AD-${yy}${mm}${dd}-${String(randomInt(0, 100000)).padStart(5, "0")}`;
}

function returnUrlFor(orderNumber) {
  const sep = RETURN_URL.includes("?") ? "&" : "?";
  return `${RETURN_URL}${sep}order=${encodeURIComponent(orderNumber)}`;
}

function accountUrl() {
  return `${SITE_URL}/#/account`;
}

// ---------- Тексты уведомлений ----------

function itemsText(order) {
  const lines = asArray(order.items).map(
    (i) => `• ${i.title}${materialSuffix(i.material)} — ${i.quantity} шт. × ${formatRub(i.price)}`
  );
  if (Number(order.delivery_cost) > 0) lines.push(`• Доставка — ${formatRub(order.delivery_cost)}`);
  return lines.join("\n");
}

function itemsHtml(order) {
  const rows = asArray(order.items)
    .map(
      (i) => `<tr>
        <td style="padding:6px 0;border-bottom:1px solid #eee">${escapeHtml(i.title)}${escapeHtml(materialSuffix(i.material))}</td>
        <td style="padding:6px 0;border-bottom:1px solid #eee;text-align:center;white-space:nowrap">${i.quantity} шт.</td>
        <td style="padding:6px 0;border-bottom:1px solid #eee;text-align:right;white-space:nowrap">${escapeHtml(formatRub(i.price * i.quantity))}</td>
      </tr>`
    )
    .join("");
  const delivery =
    Number(order.delivery_cost) > 0
      ? `<tr><td style="padding:6px 0;border-bottom:1px solid #eee">Доставка ${escapeHtml(DELIVERY_METHODS[order.delivery_method] ?? "")}</td><td></td>
         <td style="padding:6px 0;border-bottom:1px solid #eee;text-align:right;white-space:nowrap">${escapeHtml(formatRub(order.delivery_cost))}</td></tr>`
      : "";
  return `<table style="width:100%;border-collapse:collapse;margin:12px 0">${rows}${delivery}
    <tr><td colspan="2" style="padding-top:10px;font-weight:bold">Итого</td>
    <td style="padding-top:10px;text-align:right;font-weight:bold;white-space:nowrap">${escapeHtml(formatRub(order.total))}</td></tr>
  </table>`;
}

function deliveryHtml(order) {
  return `<p style="margin:0 0 4px"><b>Получатель:</b> ${escapeHtml(order.full_name)}, ${escapeHtml(order.phone ? `+${order.phone}` : "")}</p>
    <p style="margin:0 0 4px"><b>Доставка:</b> ${escapeHtml(DELIVERY_METHODS[order.delivery_method] ?? order.delivery_method)}</p>
    <p style="margin:0 0 4px"><b>Адрес:</b> ${escapeHtml(order.address)}</p>
    ${order.comment ? `<p style="margin:0 0 4px"><b>Комментарий:</b> ${escapeHtml(order.comment)}</p>` : ""}`;
}

function shopOrderText(order, headline) {
  return [
    headline,
    "",
    `Заказ: ${order.order_number}`,
    `Имя: ${order.full_name}`,
    `Телефон: +${order.phone}`,
    `E-mail: ${order.email}`,
    `Доставка: ${DELIVERY_METHODS[order.delivery_method] ?? order.delivery_method}`,
    `Адрес: ${order.address}`,
    order.address_lat != null ? `Карта: https://yandex.ru/maps/?pt=${order.address_lon},${order.address_lat}&z=16` : null,
    order.comment ? `Комментарий: ${order.comment}` : null,
    "",
    Number(order.delivery_cost) > 0 ? `Доставка: ${formatRub(order.delivery_cost)}` : null,
    `Сумма: ${formatRub(order.total)}`,
    order.payment_id ? `ID платежа: ${order.payment_id}` : null,
    "",
    "Товары:",
    itemsText(order),
  ]
    .filter((line) => line !== null)
    .join("\n");
}

async function notifyOrderCreated(order) {
  const tasks = [
    sendTelegram(shopOrderText(order, "🆕 Новый заказ (ожидает оплаты)")),
    sendEmail({
      to: order.email,
      subject: `Заказ ${order.order_number} принят — АNТИК.Детство`,
      text: [
        `Здравствуйте, ${order.full_name}!`,
        "",
        `Мы получили ваш заказ ${order.order_number} на сумму ${formatRub(order.total)}.`,
        "Как только оплата пройдёт, мы пришлём подтверждение и начнём собирать посылку.",
        "",
        itemsText(order),
        "",
        `Статус заказа можно смотреть в личном кабинете: ${accountUrl()}`,
      ].join("\n"),
      html: emailLayout(
        `Заказ ${order.order_number} принят`,
        `<p>Здравствуйте, ${escapeHtml(order.full_name)}!</p>
         <p>Мы получили ваш заказ. Как только оплата пройдёт, пришлём подтверждение и начнём собирать посылку.</p>
         ${itemsHtml(order)}
         ${deliveryHtml(order)}
         <p style="margin-top:18px"><a href="${accountUrl()}" style="color:#7a2e2e">Открыть личный кабинет</a> — там виден статус заказа и можно оплатить его, если оплата не завершилась.</p>`
      ),
    }),
  ];
  if (SHOP_EMAIL) {
    tasks.push(
      sendEmail({
        to: SHOP_EMAIL,
        replyTo: order.email,
        subject: `Новый заказ ${order.order_number} — ожидает оплаты`,
        text: shopOrderText(order, "Новый заказ (ожидает оплаты)"),
      })
    );
  }
  await Promise.allSettled(tasks);
}

async function notifyOrderPaid(order) {
  const tasks = [
    sendTelegram(shopOrderText(order, "✅ Заказ оплачен")),
    sendEmail({
      to: order.email,
      subject: `Оплата заказа ${order.order_number} получена — АNТИК.Детство`,
      text: [
        `Здравствуйте, ${order.full_name}!`,
        "",
        `Оплата заказа ${order.order_number} на сумму ${formatRub(order.total)} получена. Спасибо!`,
        "Мы соберём и отправим посылку, а трек-номер пришлём письмом и покажем в личном кабинете.",
        "",
        itemsText(order),
        "",
        accountUrl(),
      ].join("\n"),
      html: emailLayout(
        "Оплата получена — спасибо!",
        `<p>Здравствуйте, ${escapeHtml(order.full_name)}!</p>
         <p>Оплата заказа <b>${escapeHtml(order.order_number)}</b> получена. Мы бережно упакуем игрушки и отправим посылку, а трек-номер пришлём письмом.</p>
         ${itemsHtml(order)}
         ${deliveryHtml(order)}
         <p style="margin-top:18px"><a href="${accountUrl()}" style="color:#7a2e2e">Следить за заказом в личном кабинете</a></p>`
      ),
    }),
  ];
  if (SHOP_EMAIL) {
    tasks.push(
      sendEmail({
        to: SHOP_EMAIL,
        replyTo: order.email,
        subject: `✅ Оплачен заказ ${order.order_number} — ${formatRub(order.total)}`,
        text: shopOrderText(order, "Заказ оплачен"),
      })
    );
  }
  await Promise.allSettled(tasks);
}

async function notifyStatusChanged(order, comment) {
  const label = ORDER_STATUSES[order.status] ?? order.status;
  const trackLine = order.tracking_number ? `Трек-номер для отслеживания: ${order.tracking_number}` : null;
  return sendEmail({
    to: order.email,
    subject: `Заказ ${order.order_number}: ${label} — АNТИК.Детство`,
    text: [
      `Здравствуйте, ${order.full_name}!`,
      "",
      `Статус вашего заказа ${order.order_number}: ${label}.`,
      trackLine,
      comment ? `Комментарий магазина: ${comment}` : null,
      "",
      accountUrl(),
    ]
      .filter((line) => line !== null)
      .join("\n"),
    html: emailLayout(
      `Заказ ${order.order_number}: ${label}`,
      `<p>Здравствуйте, ${escapeHtml(order.full_name)}!</p>
       <p>Статус вашего заказа изменился: <b>${escapeHtml(label)}</b>.</p>
       ${trackLine ? `<p>${escapeHtml(trackLine)}</p>` : ""}
       ${comment ? `<p><b>Комментарий магазина:</b> ${escapeHtml(comment)}</p>` : ""}
       <p style="margin-top:18px"><a href="${accountUrl()}" style="color:#7a2e2e">Открыть личный кабинет</a></p>`
    ),
  });
}

// ---------- Работа с базой ----------

async function resolveItems(cartItems) {
  const normalized = [];
  let total = 0;
  for (let index = 0; index < cartItems.length; index += 1) {
    const item = cartItems[index] ?? {};
    const productId = String(item.product?.id ?? item.productId ?? "").trim();
    if (!productId) throw Object.assign(new Error(`Не указан товар в позиции ${index + 1}`), { status: 400 });

    const quantity = Math.max(1, Math.min(99, Math.floor(Number(item.quantity) || 1)));
    const [row] = await sql`SELECT id, title, price, in_stock, image FROM products WHERE id = ${productId}`;
    if (!row) throw Object.assign(new Error("Один из товаров больше не продаётся — обновите корзину"), { status: 409 });
    if (!row.in_stock) {
      throw Object.assign(new Error(`Товар «${row.title}» закончился — удалите его из корзины`), { status: 409 });
    }
    const price = Number(row.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw Object.assign(new Error(`У товара «${row.title}» не указана цена`), { status: 409 });
    }
    const material =
      item.materialChoice === "glass" ? "glass" : item.materialChoice === "unbreakable" ? "unbreakable" : null;

    total += price * quantity;
    const image = typeof row.image === "string" && !row.image.startsWith("data:") ? row.image : "";
    normalized.push({ id: row.id, title: row.title, quantity, price, material, image });
  }
  return { items: normalized, total: Math.round(total * 100) / 100 };
}

async function findOrderByNumberForUser(orderNumber, userId) {
  const [row] = await sql`
    SELECT * FROM orders WHERE order_number = ${orderNumber} AND user_id = ${userId}
  `;
  return row ?? null;
}

/**
 * Синхронизирует заказ с платежом YooKassa (вызывается вебхуком и при возврате покупателя).
 * Уведомление «оплачен» отправляется ровно один раз благодаря условию status = 'pending_payment'.
 */
export async function syncOrderWithPayment(payment) {
  const orderId = payment?.metadata?.orderId;
  let order = null;
  if (orderId) {
    [order] = await sql`SELECT * FROM orders WHERE id = ${orderId}`;
  }
  if (!order && payment?.id) {
    [order] = await sql`SELECT * FROM orders WHERE payment_id = ${payment.id}`;
  }
  if (!order) return null;

  if (payment.status === "succeeded") {
    const history = JSON.stringify([
      { status: "paid", at: new Date().toISOString(), comment: "Оплата получена" },
    ]);
    const [updated] = await sql`
      UPDATE orders SET
        status = 'paid',
        payment_status = 'succeeded',
        payment_id = ${payment.id},
        paid_at = now(),
        updated_at = now(),
        status_history = status_history || ${history}::jsonb
      WHERE id = ${order.id} AND status = 'pending_payment'
      RETURNING *
    `;
    if (updated) {
      await notifyOrderPaid(updated);
      return updated;
    }
    return order;
  }

  if (order.status === "pending_payment" && order.payment_id === payment.id && order.payment_status !== payment.status) {
    const [updated] = await sql`
      UPDATE orders SET payment_status = ${payment.status}, updated_at = now()
      WHERE id = ${order.id}
      RETURNING *
    `;
    return updated ?? order;
  }
  return order;
}

async function startPayment(order) {
  const payment = await createYookassaPayment(order, returnUrlFor(order.order_number));
  const [updated] = await sql`
    UPDATE orders SET payment_id = ${payment.id}, payment_status = ${payment.status}, updated_at = now()
    WHERE id = ${order.id}
    RETURNING *
  `;
  return { payment, order: updated ?? order };
}

// ---------- Маршруты ----------

export function registerOrderRoutes(app) {
  /** Оформление заказа: сохраняем в базу, создаём платёж, шлём уведомления. */
  const createOrder = async (req, res) => {
    if (!isYookassaConfigured()) {
      return res.status(500).json({ error: "Оплата временно недоступна (YooKassa не настроена)" });
    }
    try {
      const body = req.body ?? {};
      const [user] = await sql`SELECT id, email, full_name, phone, address FROM users WHERE id = ${req.userId}`;
      if (!user) return res.status(401).json({ error: "Требуется вход в личный кабинет" });

      const fullName = String(body.fullName ?? "").trim().replace(/\s+/g, " ");
      if (fullName.length < 5 || fullName.length > 120) {
        return res.status(400).json({ error: "Укажите ФИО полностью" });
      }

      let phone = String(body.phone ?? "").replace(/\D/g, "");
      if (phone.length === 11 && phone.startsWith("8")) phone = `7${phone.slice(1)}`;
      if (phone.length !== 11 || !phone.startsWith("7")) {
        return res.status(400).json({ error: "Телефон должен содержать 11 цифр и начинаться с +7" });
      }

      const deliveryMethod = String(body.deliveryMethod ?? "");
      if (!DELIVERY_METHODS[deliveryMethod]) {
        return res.status(400).json({ error: "Выберите способ доставки" });
      }

      const address = String(body.address ?? "").trim();
      if (address.length < 8 || address.length > 400) {
        return res.status(400).json({ error: "Укажите полный адрес доставки" });
      }

      const lat = Number(body.addressLat);
      const lon = Number(body.addressLon);
      const hasCoords =
        body.addressLat != null && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

      const comment = body.comment ? String(body.comment).trim().slice(0, 1000) : null;

      if (body.consent !== true) {
        return res.status(400).json({ error: "Нужно согласие на обработку персональных данных" });
      }

      if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
        return res.status(400).json({ error: "Корзина пуста" });
      }

      const { items, total: itemsTotal } = await resolveItems(body.items);
      const clientTotal = Number(body.totalPrice);
      if (Number.isFinite(clientTotal) && Math.abs(clientTotal - itemsTotal) > 0.02) {
        return res.status(409).json({ error: "Цены в корзине изменились — обновите страницу и проверьте заказ" });
      }

      // СДЭК: пункт выдачи и стоимость доставки считаем на сервере, клиенту не доверяем.
      let deliveryCost = 0;
      let cdekInfo = null;
      let finalAddress = address;
      if (deliveryMethod === "cdek" && isCdekConfigured()) {
        const pointCode = String(body.cdek?.pointCode ?? "").trim();
        if (!pointCode) return res.status(400).json({ error: "Выберите пункт выдачи СДЭК" });
        let calc;
        try {
          calc = await calculateDelivery({ pointCode, items, declaredValue: itemsTotal });
        } catch (err) {
          console.error("CDEK calc on order:", err.details ?? err);
          return res.status(err.status === 400 ? 400 : 502).json({
            error: err.status === 400 ? err.message : "СДЭК не отвечает — попробуйте ещё раз через минуту",
          });
        }
        const clientDelivery = Number(body.deliveryCost);
        if (Number.isFinite(clientDelivery) && Math.abs(clientDelivery - calc.price) > 1) {
          return res.status(409).json({
            error: `Стоимость доставки СДЭК изменилась: теперь ${formatRub(calc.price)}. Проверьте заказ и оформите его ещё раз.`,
            deliveryCost: calc.price,
          });
        }
        deliveryCost = calc.price;
        cdekInfo = {
          pointCode: calc.point.code,
          pointName: calc.point.name,
          pointAddress: calc.point.addressFull || calc.point.address,
          city: calc.point.city,
          cityCode: calc.point.cityCode,
          tariffCode: TARIFF_CODE,
          price: calc.price,
          periodMin: calc.periodMin,
          periodMax: calc.periodMax,
        };
        finalAddress = `Пункт выдачи СДЭК ${calc.point.code}: ${cdekInfo.pointAddress}`.slice(0, 400);
      }
      const total = Math.round((itemsTotal + deliveryCost) * 100) / 100;

      const history = JSON.stringify([
        { status: "pending_payment", at: new Date().toISOString(), comment: "Заказ оформлен" },
      ]);

      let order = null;
      for (let attempt = 0; attempt < 5 && !order; attempt += 1) {
        const orderNumber = generateOrderNumber();
        const rows = await sql`
          INSERT INTO orders (
            order_number, user_id, email, full_name, phone, delivery_method, address,
            address_lat, address_lon, comment, items, total, delivery_cost, cdek,
            status, status_history, pd_consent_at
          ) VALUES (
            ${orderNumber}, ${user.id}, ${user.email}, ${fullName}, ${phone}, ${deliveryMethod}, ${finalAddress},
            ${hasCoords && !cdekInfo ? lat : null}, ${hasCoords && !cdekInfo ? lon : null}, ${comment},
            ${JSON.stringify(items)}::jsonb, ${total}, ${deliveryCost}, ${cdekInfo ? JSON.stringify(cdekInfo) : null}::jsonb,
            'pending_payment', ${history}::jsonb, now()
          )
          ON CONFLICT (order_number) DO NOTHING
          RETURNING *
        `;
        order = rows[0] ?? null;
      }
      if (!order) return res.status(500).json({ error: "Не удалось создать заказ, попробуйте ещё раз" });

      // Запоминаем данные в профиле — в следующий раз форма заполнится сама.
      await sql`
        UPDATE users SET
          full_name = COALESCE(NULLIF(full_name, ''), ${fullName}),
          phone = COALESCE(NULLIF(phone, ''), ${phone}),
          address = COALESCE(NULLIF(address, ''), ${cdekInfo ? null : address}),
          updated_at = now()
        WHERE id = ${user.id}
      `;

      let payment;
      try {
        ({ payment, order } = await startPayment(order));
      } catch (err) {
        console.error("YooKassa create error", err.status, err.details ?? err);
        await sendTelegram(shopOrderText(order, "⚠️ Заказ создан, но платёж YooKassa не создался"));
        return res.status(502).json({
          error: "Не удалось создать платёж. Заказ сохранён — оплатить его можно из личного кабинета.",
          orderNumber: order.order_number,
        });
      }

      await notifyOrderCreated(order);

      return res.json({
        orderId: order.id,
        orderNumber: order.order_number,
        paymentId: payment.id,
        confirmationUrl: payment?.confirmation?.confirmation_url,
        status: payment.status,
      });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("Create order error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  };

  app.post("/create-payment", withSchema, requireUser, createOrder);
  app.post("/api/orders", withSchema, requireUser, createOrder);

  app.get("/api/orders/my", withSchema, requireUser, async (req, res) => {
    try {
      const rows = await sql`
        SELECT * FROM orders WHERE user_id = ${req.userId} ORDER BY created_at DESC LIMIT 200
      `;
      return res.json(rows.map((r) => orderToDto(r)));
    } catch (err) {
      console.error("My orders error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  /** Заказ покупателя + сверка оплаты с YooKassa (если вебхук ещё не дошёл). */
  app.get("/api/orders/:number", withSchema, requireUser, async (req, res) => {
    try {
      let order = await findOrderByNumberForUser(String(req.params.number), req.userId);
      if (!order) return res.status(404).json({ error: "Заказ не найден" });
      if (order.status === "pending_payment" && order.payment_id && isYookassaConfigured()) {
        try {
          const payment = await getYookassaPayment(order.payment_id);
          order = (await syncOrderWithPayment(payment)) ?? order;
        } catch (err) {
          console.error("Payment check error:", err.details ?? err);
        }
      }
      return res.json(orderToDto(order));
    } catch (err) {
      console.error("Order get error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  /** Повторная попытка оплаты неоплаченного заказа. */
  app.post("/api/orders/:number/pay", withSchema, requireUser, async (req, res) => {
    if (!isYookassaConfigured()) {
      return res.status(500).json({ error: "Оплата временно недоступна" });
    }
    try {
      const order = await findOrderByNumberForUser(String(req.params.number), req.userId);
      if (!order) return res.status(404).json({ error: "Заказ не найден" });
      if (order.status !== "pending_payment") {
        return res.status(409).json({ error: "Этот заказ не ожидает оплаты" });
      }
      // Проверяем, что все товары всё ещё в наличии.
      for (const item of asArray(order.items)) {
        const [row] = await sql`SELECT in_stock, title FROM products WHERE id = ${item.id}`;
        if (!row || !row.in_stock) {
          return res.status(409).json({
            error: `Товар «${item.title}» закончился. Напишите нам — подберём замену или отменим заказ.`,
          });
        }
      }
      const { payment } = await startPayment(order);
      return res.json({
        orderNumber: order.order_number,
        paymentId: payment.id,
        confirmationUrl: payment?.confirmation?.confirmation_url,
      });
    } catch (err) {
      console.error("Order pay error:", err.details ?? err);
      return res.status(502).json({ error: "Не удалось создать платёж, попробуйте позже" });
    }
  });

  // ----- Админка -----

  app.get("/api/admin/orders", withSchema, requireAdmin, async (_req, res) => {
    try {
      const rows = await sql`SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000`;
      return res.json(rows.map((r) => orderToDto(r, { admin: true })));
    } catch (err) {
      console.error("Admin orders error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  app.patch("/api/admin/orders/:id", withSchema, requireAdmin, async (req, res) => {
    try {
      const [existing] = await sql`SELECT * FROM orders WHERE id = ${req.params.id}`;
      if (!existing) return res.status(404).json({ error: "Заказ не найден" });

      const body = req.body ?? {};
      const nextStatus = body.status != null ? String(body.status) : existing.status;
      if (!ORDER_STATUSES[nextStatus]) return res.status(400).json({ error: "Неизвестный статус" });

      const tracking =
        body.trackingNumber !== undefined
          ? String(body.trackingNumber ?? "").trim().slice(0, 100) || null
          : existing.tracking_number;
      const adminNote =
        body.adminNote !== undefined ? String(body.adminNote ?? "").trim().slice(0, 2000) || null : existing.admin_note;
      const customerComment = body.comment ? String(body.comment).trim().slice(0, 1000) : "";
      const notifyCustomer = body.notifyCustomer !== false;

      const statusChanged = nextStatus !== existing.status;
      const trackingChanged = (tracking ?? null) !== (existing.tracking_number ?? null);

      const history = asArray(existing.status_history);
      if (statusChanged || customerComment || trackingChanged) {
        history.push({
          status: nextStatus,
          at: new Date().toISOString(),
          comment: customerComment || (trackingChanged && tracking ? `Трек-номер: ${tracking}` : null),
        });
      }

      const [updated] = await sql`
        UPDATE orders SET
          status = ${nextStatus},
          tracking_number = ${tracking},
          admin_note = ${adminNote},
          status_history = ${JSON.stringify(history)}::jsonb,
          paid_at = CASE WHEN ${nextStatus} = 'paid' AND paid_at IS NULL THEN now() ELSE paid_at END,
          updated_at = now()
        WHERE id = ${existing.id}
        RETURNING *
      `;

      let emailed = false;
      if (notifyCustomer && (statusChanged || trackingChanged || customerComment)) {
        emailed = await notifyStatusChanged(updated, customerComment);
      }

      return res.json({ order: orderToDto(updated, { admin: true }), emailed });
    } catch (err) {
      console.error("Admin order patch error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  // ----- СДЭК: отправления из админки -----

  async function saveCdekState(order, patch, historyComment) {
    const current = asObject(order.cdek) ?? {};
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    const history = asArray(order.status_history);
    if (historyComment) history.push({ status: order.status, at: new Date().toISOString(), comment: historyComment });
    const tracking = !order.tracking_number && next.number ? next.number : order.tracking_number;
    const [updated] = await sql`
      UPDATE orders SET
        cdek = ${JSON.stringify(next)}::jsonb,
        tracking_number = ${tracking},
        status_history = ${JSON.stringify(history)}::jsonb,
        updated_at = now()
      WHERE id = ${order.id}
      RETURNING *
    `;
    return updated;
  }

  async function pollShipment(uuid, attempts) {
    let info = null;
    for (let i = 0; i < attempts; i += 1) {
      await new Promise((r) => setTimeout(r, 1500));
      info = await getShipment(uuid);
      if (info.number || info.requestState === "INVALID") break;
    }
    return info;
  }

  app.post("/api/admin/orders/:id/cdek", withSchema, requireAdmin, async (req, res) => {
    if (!isCdekConfigured()) return res.status(503).json({ error: "СДЭК не настроен на сервере" });
    try {
      const [order] = await sql`SELECT * FROM orders WHERE id = ${req.params.id}`;
      if (!order) return res.status(404).json({ error: "Заказ не найден" });
      if (order.delivery_method !== "cdek") return res.status(400).json({ error: "Этот заказ доставляется не СДЭК" });
      if (order.status === "pending_payment" || order.status === "cancelled") {
        return res.status(409).json({ error: "Отправление создаётся только для оплаченного заказа" });
      }
      const cdek = asObject(order.cdek);
      if (!cdek?.pointCode) {
        return res.status(400).json({ error: "В заказе нет пункта выдачи СДЭК — создайте отправление в кабинете СДЭК вручную" });
      }
      if (cdek.uuid && cdek.requestState !== "INVALID") {
        return res.status(409).json({ error: "Отправление уже создано — обновите статус" });
      }

      const uuid = await createShipment(order, cdek);
      const info = (await pollShipment(uuid, 4)) ?? { uuid };
      const updated = await saveCdekState(
        order,
        { ...info, uuid },
        info.number ? `Создано отправление СДЭК, трек-номер ${info.number}` : null
      );
      return res.json({ order: orderToDto(updated, { admin: true }) });
    } catch (err) {
      console.error("CDEK create error:", err.details ?? err);
      return res.status(502).json({ error: `СДЭК: ${cdekErrorText(err)}` });
    }
  });

  app.post("/api/admin/orders/:id/cdek/refresh", withSchema, requireAdmin, async (req, res) => {
    if (!isCdekConfigured()) return res.status(503).json({ error: "СДЭК не настроен на сервере" });
    try {
      const [order] = await sql`SELECT * FROM orders WHERE id = ${req.params.id}`;
      if (!order) return res.status(404).json({ error: "Заказ не найден" });
      const cdek = asObject(order.cdek);
      if (!cdek?.uuid) return res.status(400).json({ error: "Отправление СДЭК ещё не создано" });
      const info = await getShipment(cdek.uuid);
      const firstNumber = info.number && !cdek.number;
      const updated = await saveCdekState(order, info, firstNumber ? `Создано отправление СДЭК, трек-номер ${info.number}` : null);
      return res.json({ order: orderToDto(updated, { admin: true }) });
    } catch (err) {
      console.error("CDEK refresh error:", err.details ?? err);
      return res.status(502).json({ error: `СДЭК: ${cdekErrorText(err)}` });
    }
  });

  app.get("/api/admin/orders/:id/cdek/waybill", withSchema, requireAdmin, async (req, res) => {
    if (!isCdekConfigured()) return res.status(503).json({ error: "СДЭК не настроен на сервере" });
    try {
      const [order] = await sql`SELECT order_number, cdek FROM orders WHERE id = ${req.params.id}`;
      const cdek = asObject(order?.cdek);
      if (!cdek?.uuid) return res.status(400).json({ error: "Отправление СДЭК ещё не создано" });
      const pdf = await getWaybillPdf(cdek.uuid);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="cdek-${order.order_number}.pdf"`);
      return res.send(pdf);
    } catch (err) {
      console.error("CDEK waybill error:", err.details ?? err);
      return res.status(err.status === 504 ? 504 : 502).json({ error: `СДЭК: ${cdekErrorText(err)}` });
    }
  });

  /**
   * Вебхук YooKassa. YooKassa не подписывает уведомления, поэтому мы не доверяем телу запроса:
   * берём id платежа и запрашиваем его статус напрямую у YooKassa.
   */
  app.post("/yookassa-webhook", async (req, res) => {
    const paymentId = req.body?.object?.id;
    if (!paymentId || typeof paymentId !== "string") return res.json({ ok: true });
    if (!isYookassaConfigured() || !sql) return res.status(500).json({ error: "Not configured" });
    try {
      const { ensureSchema } = await import("./schema.js");
      await ensureSchema();
      const payment = await getYookassaPayment(paymentId);
      const order = await syncOrderWithPayment(payment);
      if (!order && payment.status === "succeeded") {
        // Платёж без заказа в базе (старая версия сайта) — хотя бы сообщим в Telegram.
        await sendTelegram(
          `✅ Оплачен платёж ${payment.id} на ${payment.amount?.value ?? "?"} ₽ (заказ не найден в базе)\n${payment.description ?? ""}`
        );
      }
      return res.json({ ok: true });
    } catch (err) {
      console.error("YooKassa webhook error:", err.details ?? err);
      // 500 → YooKassa повторит уведомление позже.
      return res.status(500).json({ error: "Webhook processing failed" });
    }
  });
}

