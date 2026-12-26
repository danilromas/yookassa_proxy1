import { escapeHtml } from "./mailer.js";

/**
 * Письма покупателю о заказе: шаги заказа, трек-номер, куда и когда ждать посылку.
 * Вёрстка на таблицах и инлайн-стилях — так письмо одинаково выглядит в Mail.ru,
 * Яндекс Почте, Gmail и на телефоне.
 */

const SITE_URL = String(process.env.PUBLIC_SITE_URL || "https://antikdetstvo.ru").replace(/\/$/, "");
const SHOP_PHONE = process.env.SHOP_PHONE || "8 937 064-95-05";
const SHOP_CONTACT_EMAIL = process.env.SHOP_CONTACT_EMAIL || "antikdetstvo@mail.ru";
const SHOP_TELEGRAM = process.env.SHOP_TELEGRAM || "@ANTIK_Detstvo";

const C = {
  page: "#f6f2ec",
  card: "#ffffff",
  ink: "#2b2420",
  muted: "#8a7f76",
  line: "#e9e0d5",
  brand: "#7a2e2e",
  soft: "#f8f3ed",
};
const SERIF = "Georgia,'Times New Roman',serif";
const SANS = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const DELIVERY_NAMES = { post: "Почта России", yandex: "Яндекс Доставка", cdek: "СДЭК" };
const STATUS_NAMES = {
  pending_payment: "Ожидает оплаты",
  paid: "Оплачен",
  processing: "Собирается",
  shipped: "Отправлен",
  delivered: "Доставлен",
  cancelled: "Отменён",
};

// ---------- Мелкие помощники ----------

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

function rub(value) {
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(Number(value) || 0)} ₽`;
}

function materialSuffix(material) {
  if (material === "glass") return " (стеклянная)";
  if (material === "unbreakable") return " (небьющаяся)";
  return "";
}

/** «Петров Пётр Петрович» → «Пётр»; если имя не угадать — ФИО целиком. */
export function greetingName(fullName) {
  const parts = String(fullName ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0];
  if (parts.length === 3 && /(вич|вна|ична|чна|оглы|кызы)$/i.test(parts[2])) return parts[1];
  return parts.join(" ");
}

export function trackingUrl(order) {
  const code = String(order.tracking_number ?? "").trim();
  if (!code) return null;
  const encoded = encodeURIComponent(code);
  if (order.delivery_method === "cdek") return `https://www.cdek.ru/ru/tracking/?order_id=${encoded}`;
  if (order.delivery_method === "post") return `https://www.pochta.ru/tracking?barcode=${encoded}`;
  return null;
}

const dayMonth = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", timeZone: "Europe/Moscow" });
const dayOnly = new Intl.DateTimeFormat("ru-RU", { day: "numeric", timeZone: "Europe/Moscow" });
const monthOnly = new Intl.DateTimeFormat("ru-RU", { month: "numeric", timeZone: "Europe/Moscow" });

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 3600 * 1000);
}

/** Ориентир получения: дата отправки + срок СДЭК, например «20–22 декабря». */
export function etaText(order, now = new Date()) {
  const cdek = asObject(order.cdek);
  const min = Number(cdek?.periodMin);
  const max = Number(cdek?.periodMax);
  if (!Number.isFinite(min) && !Number.isFinite(max)) return null;
  const base = cdek?.shippedAt ? new Date(cdek.shippedAt) : now;
  const from = addDays(base, Number.isFinite(min) ? min : max);
  const to = addDays(base, Number.isFinite(max) ? max : min);
  if (dayMonth.format(from) === dayMonth.format(to)) return dayMonth.format(to);
  if (monthOnly.format(from) === monthOnly.format(to)) return `${dayOnly.format(from)}–${dayMonth.format(to)}`;
  return `${dayMonth.format(from)} – ${dayMonth.format(to)}`;
}

function periodText(order) {
  const cdek = asObject(order.cdek);
  const min = Number(cdek?.periodMin);
  const max = Number(cdek?.periodMax);
  if (!Number.isFinite(min) && !Number.isFinite(max)) return null;
  const n = Number.isFinite(max) ? max : min;
  const mod10 = n % 10;
  const mod100 = n % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "день" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "дня" : "дней";
  const range = Number.isFinite(min) && Number.isFinite(max) && min !== max ? `${min}–${max}` : String(n);
  return `${range} ${word} после отправки`;
}

function destination(order) {
  const cdek = asObject(order.cdek);
  if (order.delivery_method === "cdek" && cdek?.pointAddress) {
    return { label: "Пункт выдачи СДЭК", address: cdek.pointAddress };
  }
  return { label: DELIVERY_NAMES[order.delivery_method] ?? "Доставка", address: order.address };
}

// ---------- Блоки письма ----------

function stepsHtml(labels, currentIndex) {
  const width = Math.floor(100 / labels.length);
  const cells = labels
    .map((label, i) => {
      const done = i < currentIndex;
      const current = i === currentIndex;
      const circle = done
        ? `background:${C.brand};color:#ffffff;border:2px solid ${C.brand};`
        : current
          ? `background:${C.brand};color:#ffffff;border:2px solid ${C.brand};`
          : `background:#ffffff;color:${C.ink};border:2px solid ${C.ink};`;
      const labelStyle = current
        ? `color:${C.ink};font-weight:bold;`
        : done
          ? `color:${C.ink};`
          : `color:${C.muted};`;
      return `<td width="${width}%" align="center" valign="top" style="padding:0 2px">
        <div style="width:40px;height:40px;line-height:40px;border-radius:50%;${circle}font-family:${SANS};font-size:16px;font-weight:bold;text-align:center;margin:0 auto">${done ? "&#10003;" : i + 1}</div>
        <div style="font-family:${SANS};font-size:12px;line-height:1.3;margin-top:8px;${labelStyle}">${escapeHtml(label)}</div>
      </td>`;
    })
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 6px"><tr>${cells}</tr></table>`;
}

function trackHtml(order) {
  if (!order.tracking_number) return "";
  const note =
    order.delivery_method === "cdek"
      ? "Назовите его в пункте выдачи · статус обновляется в течение дня"
      : "По нему можно следить за посылкой";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px">
    <tr><td style="background:${C.brand};border-radius:4px;padding:22px 24px">
      <div style="font-family:${SANS};font-size:12px;letter-spacing:2px;color:#f1dcd4">ТРЕК-НОМЕР</div>
      <div style="font-family:${SANS};font-size:28px;font-weight:bold;letter-spacing:1px;color:#ffffff;margin:6px 0 8px">${escapeHtml(order.tracking_number)}</div>
      <div style="font-family:${SANS};font-size:14px;line-height:1.5;color:#f6e9e4">${note}</div>
    </td></tr>
  </table>`;
}

function detailsHtml(rows) {
  const list = rows.filter((r) => r && r.value);
  if (!list.length) return "";
  const body = list
    .map(
      (r, i) => `<tr>
        <td width="36%" valign="top" style="padding:16px 12px 16px 0;${i ? `border-top:1px solid ${C.line};` : ""}font-family:${SANS};font-size:15px;line-height:1.5;color:${C.muted}">${escapeHtml(r.label)}</td>
        <td valign="top" style="padding:16px 0;${i ? `border-top:1px solid ${C.line};` : ""}font-family:${SANS};font-size:15px;line-height:1.5;color:${C.ink};${r.bold ? "font-weight:bold;" : ""}">${r.html ?? escapeHtml(r.value)}</td>
      </tr>`
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px;border-top:2px solid ${C.ink}">${body}</table>`;
}

function itemsHtml(order) {
  const items = asArray(order.items);
  if (!items.length) return "";
  const rows = items
    .map(
      (i) => `<tr>
        <td style="padding:8px 8px 8px 0;font-family:${SANS};font-size:14px;line-height:1.4;color:${C.ink}">${escapeHtml(i.title)}${escapeHtml(materialSuffix(i.material))}<span style="color:${C.muted}"> × ${Number(i.quantity) || 1}</span></td>
        <td align="right" style="padding:8px 0;font-family:${SANS};font-size:14px;color:${C.ink};white-space:nowrap">${escapeHtml(rub(Number(i.price) * (Number(i.quantity) || 1)))}</td>
      </tr>`
    )
    .join("");
  const delivery =
    Number(order.delivery_cost) > 0
      ? `<tr><td style="padding:8px 8px 8px 0;font-family:${SANS};font-size:14px;color:${C.ink}">Доставка ${escapeHtml(DELIVERY_NAMES[order.delivery_method] ?? "")}</td>
         <td align="right" style="padding:8px 0;font-family:${SANS};font-size:14px;color:${C.ink};white-space:nowrap">${escapeHtml(rub(order.delivery_cost))}</td></tr>`
      : "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;background:${C.soft};border-radius:4px">
    <tr><td style="padding:18px 20px">
      <div style="font-family:${SANS};font-size:12px;letter-spacing:2px;color:${C.muted};margin-bottom:6px">СОСТАВ ЗАКАЗА</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        ${rows}${delivery}
        <tr><td style="padding:12px 8px 0 0;border-top:1px solid ${C.line};font-family:${SANS};font-size:15px;font-weight:bold;color:${C.ink}">Итого</td>
        <td align="right" style="padding:12px 0 0;border-top:1px solid ${C.line};font-family:${SANS};font-size:15px;font-weight:bold;color:${C.ink};white-space:nowrap">${escapeHtml(rub(order.total))}</td></tr>
      </table>
    </td></tr>
  </table>`;
}

function commentHtml(comment) {
  if (!comment) return "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:22px">
    <tr><td style="border-left:3px solid ${C.brand};padding:4px 0 4px 16px;font-family:${SANS};font-size:15px;line-height:1.55;color:${C.ink}">
      <div style="font-size:12px;letter-spacing:2px;color:${C.muted};margin-bottom:4px">СООБЩЕНИЕ ОТ МАГАЗИНА</div>
      ${escapeHtml(comment).replace(/\n/g, "<br>")}
    </td></tr>
  </table>`;
}

function buttonHtml(cta) {
  if (!cta?.url) return "";
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:30px auto 4px">
    <tr><td align="center" bgcolor="${C.brand}" style="background:${C.brand};border-radius:2px">
      <a href="${escapeHtml(cta.url)}" target="_blank" style="display:inline-block;padding:17px 40px;font-family:${SANS};font-size:15px;font-weight:bold;letter-spacing:2px;color:#ffffff;text-decoration:none">${escapeHtml(cta.label.toUpperCase())}</a>
    </td></tr>
  </table>`;
}

function layout({ title, preheader, kicker, heading, intro, blocks }) {
  // Номер заказа не переносим посередине («AD-261226-» / «48213»).
  const headingHtml = escapeHtml(heading).replace(/(AD-[0-9-]+)/g, '<span style="white-space:nowrap">$1</span>');
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:${C.page}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader || "")}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.page}">
  <tr><td align="center" style="padding:24px 12px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:${C.card};border:1px solid ${C.ink}">
      <tr><td align="center" style="padding:26px 24px 22px;border-bottom:1px solid ${C.ink}">
        <a href="${SITE_URL}" target="_blank" style="text-decoration:none">
          <div style="font-family:${SERIF};font-size:28px;font-weight:bold;color:${C.brand};letter-spacing:0.5px">АNТИК.Детство<sup style="font-size:12px">®</sup></div>
          <div style="font-family:${SANS};font-size:10px;letter-spacing:4px;color:${C.muted};margin-top:6px">ФАБРИКА ЁЛОЧНЫХ ИГРУШЕК</div>
        </a>
      </td></tr>
      <tr><td style="padding:32px 32px 34px">
        <div style="font-family:${SANS};font-size:12px;letter-spacing:2px;color:${C.muted};text-transform:uppercase">${escapeHtml(kicker)}</div>
        <h1 style="margin:10px 0 14px;font-family:${SERIF};font-size:28px;line-height:1.2;color:${C.ink}">${headingHtml}</h1>
        <div style="font-family:${SANS};font-size:16px;line-height:1.6;color:${C.ink}">${intro}</div>
        ${blocks.join("\n")}
      </td></tr>
      <tr><td style="padding:22px 32px;border-top:1px solid ${C.ink};font-family:${SANS};font-size:13px;line-height:1.6;color:${C.muted}">
        Это письмо отправила фабрика ёлочных игрушек «АNТИК.Детство». Если что-то не так с заказом — просто ответьте на письмо,
        напишите на <a href="mailto:${SHOP_CONTACT_EMAIL}" style="color:${C.muted}">${SHOP_CONTACT_EMAIL}</a>,
        в Telegram ${escapeHtml(SHOP_TELEGRAM)} или позвоните ${escapeHtml(SHOP_PHONE)}.
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

// ---------- Сценарии ----------

/**
 * Собирает письмо покупателю.
 * kind: created | paid | processing | shipped | ready | delivered | cancelled | update
 */
export function buildOrderEmail(order, kind, { comment = "" } = {}) {
  const num = order.order_number;
  const name = greetingName(order.full_name);
  const isCdek = order.delivery_method === "cdek";
  const cdek = asObject(order.cdek);
  const dest = destination(order);
  const accountUrl = `${SITE_URL}/#/account`;
  const track = trackingUrl(order);
  const steps = isCdek
    ? ["Заказ принят", "Собираем", "Передан в СДЭК", "В пункте выдачи", "Получен"]
    : ["Заказ принят", "Собираем", order.delivery_method === "post" ? "Передан Почте" : "Отправлен", "Получен"];
  const shippedKicker = isCdek
    ? "Посылка передана в СДЭК"
    : order.delivery_method === "post"
      ? "Посылка передана Почте России"
      : "Посылка передана в доставку";
  const whereRow = {
    label: "Куда",
    value: dest.address,
    html: `${escapeHtml(dest.label)}<br>${escapeHtml(dest.address)}`,
  };

  let e;
  switch (kind) {
    case "created":
      e = {
        subject: `Заказ № ${num} оформлен — ждём оплату`,
        kicker: "Заказ оформлен",
        heading: `Заказ № ${num} ждёт оплаты`,
        intro: "спасибо за заказ! Как только оплата пройдёт, мы начнём бережно собирать посылку.",
        stepIndex: null,
        details: [whereRow, { label: "К оплате", value: rub(order.total), bold: true }],
        items: true,
        cta: { label: "Перейти к заказу", url: accountUrl },
      };
      break;
    case "paid":
      e = {
        subject: `Заказ № ${num} оплачен, спасибо!`,
        kicker: "Оплата получена",
        heading: `Заказ № ${num} принят`,
        intro: "оплата прошла — спасибо! Мы уже готовим ваши игрушки к отправке.",
        stepIndex: 1,
        details: [
          whereRow,
          { label: "Срок доставки", value: periodText(order) },
          {
            label: "Что дальше",
            value: isCdek
              ? "Пришлём письмо с трек-номером, как только передадим посылку в СДЭК"
              : "Пришлём письмо с трек-номером, как только отправим посылку",
          },
        ],
        items: true,
        cta: { label: "Мой заказ", url: accountUrl },
      };
      break;
    case "processing":
      e = {
        subject: `Собираем заказ № ${num}`,
        kicker: "Собираем заказ",
        heading: `Заказ № ${num} собирается`,
        intro: "мы собираем и бережно упаковываем ваши игрушки.",
        stepIndex: 1,
        details: [
          whereRow,
          { label: "Что дальше", value: "Пришлём письмо с трек-номером, как только посылка уедет" },
        ],
        items: false,
        cta: { label: "Мой заказ", url: accountUrl },
      };
      break;
    case "shipped":
      e = {
        subject: `Заказ № ${num} отгружен`,
        kicker: shippedKicker,
        heading: `Заказ № ${num} отгружен`,
        intro: "посылка уехала и уже в руках службы доставки.",
        stepIndex: 2,
        track: true,
        details: [
          whereRow,
          { label: "Ориентир получения", value: etaText(order), bold: true },
          {
            label: "Что дальше",
            value: isCdek
              ? "Пришлём письмо, когда посылку можно будет забирать"
              : "Следите за посылкой по трек-номеру",
          },
        ],
        cta: track ? { label: "Отследить посылку", url: track } : { label: "Мой заказ", url: accountUrl },
      };
      break;
    case "ready":
      e = {
        subject: `Заказ № ${num} можно забирать`,
        kicker: "Посылка в пункте выдачи",
        heading: `Заказ № ${num} ждёт вас`,
        intro: "посылка приехала в пункт выдачи СДЭК — её можно забирать.",
        stepIndex: 3,
        track: true,
        details: [
          { label: "Где забрать", value: dest.address, html: `${escapeHtml(dest.label)}<br>${escapeHtml(dest.address)}` },
          { label: "Часы работы", value: cdek?.pointWorkTime || null },
          {
            label: "Что взять",
            value: "Паспорт или код получения из SMS / приложения СДЭК. Назовите трек-номер",
          },
        ],
        cta: track ? { label: "Отследить посылку", url: track } : { label: "Мой заказ", url: accountUrl },
      };
      break;
    case "delivered":
      e = {
        subject: `Заказ № ${num} получен, спасибо!`,
        kicker: "Заказ получен",
        heading: "Спасибо, что выбрали нас!",
        intro: "заказ получен. Надеемся, игрушки порадуют вас и ваших близких — будем рады фото на ёлке и отзыву.",
        stepIndex: steps.length,
        details: [],
        cta: { label: "В каталог", url: `${SITE_URL}/#/catalog` },
      };
      break;
    case "cancelled":
      e = {
        subject: `Заказ № ${num} отменён`,
        kicker: "Заказ отменён",
        heading: `Заказ № ${num} отменён`,
        intro: "заказ отменён. Если это ошибка или остались вопросы — просто ответьте на это письмо.",
        stepIndex: null,
        details: [],
        cta: { label: "В каталог", url: `${SITE_URL}/#/catalog` },
      };
      break;
    default: {
      const status = STATUS_NAMES[order.status] ?? order.status;
      const index = { paid: 1, processing: 1, shipped: 2, delivered: steps.length }[order.status];
      e = {
        subject: `Заказ № ${num}: ${status.toLowerCase()}`,
        kicker: "Новости по заказу",
        heading: `Заказ № ${num}: ${status.toLowerCase()}`,
        intro: "у вашего заказа есть новости.",
        stepIndex: index ?? null,
        track: true,
        details: [whereRow],
        cta: track ? { label: "Отследить посылку", url: track } : { label: "Мой заказ", url: accountUrl },
      };
    }
  }

  const intro = `Здравствуйте, ${escapeHtml(name)}! ${escapeHtml(e.intro.charAt(0).toUpperCase() + e.intro.slice(1))}`;
  const blocks = [
    e.stepIndex != null ? stepsHtml(steps, e.stepIndex) : "",
    e.track ? trackHtml(order) : "",
    commentHtml(comment),
    detailsHtml(e.details),
    e.items ? itemsHtml(order) : "",
    buttonHtml(e.cta),
  ];
  const subject = `${e.subject} — АNТИК.Детство`;

  const textLines = [
    `Здравствуйте, ${name}!`,
    "",
    `${e.heading}. ${e.intro.charAt(0).toUpperCase() + e.intro.slice(1)}`,
    e.track && order.tracking_number ? `\nТрек-номер: ${order.tracking_number}` : null,
    comment ? `\nСообщение от магазина: ${comment}` : null,
    "",
    ...e.details.filter((r) => r && r.value).map((r) => `${r.label}: ${r.label === "Куда" || r.label === "Где забрать" ? `${dest.label}, ${r.value}` : r.value}`),
    e.items
      ? [
          "",
          ...asArray(order.items).map((i) => `• ${i.title}${materialSuffix(i.material)} — ${i.quantity} шт. × ${rub(i.price)}`),
          Number(order.delivery_cost) > 0 ? `• Доставка — ${rub(order.delivery_cost)}` : null,
          `Итого: ${rub(order.total)}`,
        ]
          .filter((l) => l !== null)
          .join("\n")
      : null,
    "",
    e.cta?.url ? `${e.cta.label}: ${e.cta.url}` : null,
    "",
    `Вопросы по заказу: ${SHOP_CONTACT_EMAIL}, Telegram ${SHOP_TELEGRAM}, ${SHOP_PHONE}`,
  ].filter((l) => l !== null);

  return {
    subject,
    text: textLines.join("\n"),
    html: layout({ title: subject, preheader: e.intro, kicker: e.kicker, heading: e.heading, intro, blocks }),
  };
}

/** Какое письмо отправить при ручной смене статуса в админке. */
export function emailKindForStatus(status, statusChanged) {
  if (!statusChanged) return "update";
  return { paid: "paid", processing: "processing", shipped: "shipped", delivered: "delivered", cancelled: "cancelled" }[status] ?? "update";
}
