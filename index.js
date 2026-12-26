import "dotenv/config";
import express from "express";
import cors from "cors";
import fetch from "node-fetch";
import multer from "multer";
import { createClient } from "@supabase/supabase-js";
import { sql, rowToProduct, bodyToRow } from "./products-db.js";
import { withSchema } from "./lib/schema.js";
import { requireAdmin } from "./lib/auth.js";
import { mailer, MAIL_FROM, sendEmail } from "./lib/mailer.js";
import { registerOrderRoutes } from "./lib/orders.js";
import { registerAccountRoutes } from "./lib/accounts.js";
import { registerCategoryRoutes } from "./lib/categories.js";
import { registerCdekRoutes } from "./lib/cdek.js";

const app = express();
const PORT = process.env.PORT || 8787;

const {
  YOOKASSA_SHOP_ID,
  YOOKASSA_SECRET_KEY,
  PUBLIC_SITE_URL = "https://antikdetstvo.ru",
  PUBLIC_API_URL,
  ALLOWED_ORIGINS = "*",
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
  SUBSCRIBE_CONFIRM_URL,
  SUBSCRIBE_CONFIRM_SECRET,
  ORDER_NOTIFY_EMAIL,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  PRODUCT_IMAGES_BUCKET = "product-images",
} = process.env;

const DEFAULT_ORIGINS =
  "http://localhost:8080,http://localhost:5173,https://antikdetstvo.ru,https://www.antikdetstvo.ru";
const ALLOWED_ORIGIN_LIST = (ALLOWED_ORIGINS === "*" ? "*" : ALLOWED_ORIGINS || DEFAULT_ORIGINS)
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress ?? "unknown";
}

const subscribeHits = new Map();

function checkSubscribeRateLimit(ip) {
  const windowMs = 15 * 60 * 1000;
  const maxHits = 5;
  const now = Date.now();
  const entry = subscribeHits.get(ip) ?? { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count += 1;
  subscribeHits.set(ip, entry);
  return entry.count <= maxHits;
}

const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      cb(null, true);
      return;
    }
    cb(new Error("Допустимы только JPEG, PNG, WebP и GIF"));
  },
});

function getSupabaseAdmin() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
}

if (!YOOKASSA_SHOP_ID || !YOOKASSA_SECRET_KEY) {
  console.warn("⚠️  YOOKASSA_SHOP_ID or YOOKASSA_SECRET_KEY is not set. Requests will fail until you configure them.");
}

const corsOptions = {
  origin: (origin, callback) => {
    if (ALLOWED_ORIGIN_LIST.includes("*")) {
      return callback(null, true);
    }
    if (!origin) {
      return callback(null, true);
    }
    if (ALLOWED_ORIGIN_LIST.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error("Not allowed by CORS"));
  },
  credentials: false,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: "10mb" }));

registerAccountRoutes(app);
registerOrderRoutes(app);
registerCategoryRoutes(app);
registerCdekRoutes(app);

function normalizeEmail(value) {
  return String(value ?? "").trim().toLowerCase();
}

function isValidEmail(email) {
  // Базовая проверка, чтобы отсечь очевидно плохие значения.
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function productUrl(productId) {
  return `${String(PUBLIC_SITE_URL).replace(/\/$/, "")}/#/product/${productId}`;
}

function unsubscribeUrl(token) {
  const base = String(PUBLIC_API_URL || PUBLIC_SITE_URL).replace(/\/$/, "");
  return `${base}/api/product-watch/unsubscribe/${encodeURIComponent(token)}`;
}

async function notifyWatchersInStock(product) {
  if (!sql) return { ok: false, reason: "db_not_configured" };

  const rows = await sql`
    SELECT id, email, unsub_token
    FROM product_watch_subscriptions
    WHERE product_id = ${product.id}
      AND active = true
      AND notified_at IS NULL
    ORDER BY created_at ASC
  `;

  if (!rows?.length) {
    return { ok: true, sent: 0 };
  }

  let sent = 0;
  for (const row of rows) {
    const to = row.email;
    const link = productUrl(product.id);
    const unsub = unsubscribeUrl(row.unsub_token);

    try {
      // 1) Пытаемся отправить через PHP-скрипт (как и письмо о подписке).
      if (SUBSCRIBE_CONFIRM_URL && SUBSCRIBE_CONFIRM_SECRET) {
        const params = new URLSearchParams({
          secret: SUBSCRIBE_CONFIRM_SECRET,
          email: to,
          product_title: product.title,
          product_id: product.id,
          type: "restocked",
          product_url: link,
        });

        await fetch(SUBSCRIBE_CONFIRM_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        });
      } else if (mailer) {
        // 2) Fallback: если нет PHP-скрипта, но есть SMTP, используем nodemailer.
        await mailer.sendMail({
          from: MAIL_FROM,
          to,
          subject: `Товар снова в наличии: ${product.title}`,
          text: [
            `Здравствуйте!`,
            ``,
            `Товар снова в наличии: ${product.title}`,
            `Ссылка: ${link}`,
            ``,
            `Если вы больше не хотите получать уведомления: ${unsub}`,
          ].join("\n"),
          html: `
            <div style="font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial; line-height: 1.5">
              <h2 style="margin: 0 0 12px">Товар снова в наличии</h2>
              <p style="margin: 0 0 10px"><strong>${product.title}</strong></p>
              <p style="margin: 0 0 14px">
                <a href="${link}">Открыть товар на сайте</a>
              </p>
              <p style="margin: 18px 0 0; font-size: 12px; color: #6b7280">
                Не хотите получать уведомления по этому товару?
                <a href="${unsub}">Отписаться</a>
              </p>
            </div>
          `.trim(),
        });
      } else {
        console.warn("No PHP URL or SMTP configured for back-in-stock notifications");
        continue;
      }

      await sql`
        UPDATE product_watch_subscriptions
        SET notified_at = now(), active = false
        WHERE id = ${row.id}
      `;
      sent += 1;
    } catch (error) {
      console.error("Email send error:", error);
    }
  }

  return { ok: true, sent };
}

async function sendTelegramToChat(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  try {
    const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        chat_id: chatId,
        text,
      }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      console.error("Telegram sendMessage (chat) error", response.status, data);
    }
  } catch (error) {
    console.error("Telegram sendMessage (chat) exception", error);
  }
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

const contactHits = new Map();

function checkContactRateLimit(ip) {
  const windowMs = 60 * 60 * 1000;
  const maxHits = 10;
  const now = Date.now();
  const entry = contactHits.get(ip) ?? { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count += 1;
  contactHits.set(ip, entry);
  return entry.count <= maxHits;
}

app.post("/api/contact", async (req, res) => {
  const ip = clientIp(req);
  if (!checkContactRateLimit(ip)) {
    return res.status(429).json({ error: "Too many requests. Try again later." });
  }

  try {
    const name = String(req.body?.name ?? "").trim();
    const email = normalizeEmail(req.body?.email);
    const phone = req.body?.phone ? String(req.body.phone).trim() : "";
    const message = String(req.body?.message ?? "").trim();

    if (!name || name.length < 2) {
      return res.status(400).json({ error: "Invalid name" });
    }
    if (!email || !isValidEmail(email)) {
      return res.status(400).json({ error: "Invalid email" });
    }
    if (!message || message.length < 5) {
      return res.status(400).json({ error: "Invalid message" });
    }
    if (req.body?.consent !== true) {
      return res.status(400).json({ error: "Нужно согласие на обработку персональных данных" });
    }

    const text = [
      "Новое сообщение с формы контактов",
      "",
      `Имя: ${name}`,
      `Email: ${email}`,
      phone ? `Телефон: ${phone}` : null,
      "",
      message,
    ]
      .filter(Boolean)
      .join("\n");

    const shopEmail = ORDER_NOTIFY_EMAIL || MAIL_FROM;
    const results = await Promise.allSettled([
      TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID
        ? fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: `${text}\n\nСогласие на обработку ПДн: да` }),
          }).then((r) => r.ok)
        : Promise.resolve(false),
      shopEmail
        ? sendEmail({ to: shopEmail, replyTo: email, subject: `Сообщение с сайта: ${name}`, text })
        : Promise.resolve(false),
    ]);
    const delivered = results.some((r) => r.status === "fulfilled" && r.value === true);
    if (!delivered) {
      console.warn("Contact form: message was not delivered (no Telegram/e-mail configured?)");
      return res.status(503).json({ error: "Contact delivery is not configured" });
    }

    return res.json({ ok: true, message: "Спасибо! Мы свяжемся с вами в ближайшее время." });
  } catch (err) {
    console.error("Contact form error:", err);
    return res.status(500).json({ error: "Internal error" });
  }
});

// Webhook для Telegram-бота: команда /start связывает username с chat_id
app.post("/telegram-bot-webhook", async (req, res) => {
  try {
    const update = req.body || {};
    const message = update.message;
    const text = message?.text;
    const from = message?.from;
    const chat = message?.chat;

    if (text && typeof text === "string" && text.startsWith("/start") && from && chat && sql) {
      const usernameRaw = from.username ? String(from.username) : "";
      const usernameNorm = usernameRaw.trim().toLowerCase();
      const chatId = chat.id;

      if (usernameNorm && chatId) {
        await sql`
          UPDATE product_watch_subscriptions
          SET telegram_chat_id = ${chatId}
          WHERE telegram IS NOT NULL
            AND LOWER(REPLACE(telegram, '@', '')) = ${usernameNorm}
        `;

        await sendTelegramToChat(
          chatId,
          "Спасибо! Мы связали ваш Telegram с подписками на сайте. Когда выбранные игрушки появятся в наличии, вы получите сообщение здесь."
        );
      }
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error("Telegram webhook error:", err);
    return res.json({ ok: false });
  }
});

// --- API товаров (Neon) для каталога и админки ---
app.get("/api/product-watch/list", requireAdmin, async (_req, res) => {
  if (!sql) {
    return res.status(503).json({ error: "Database not configured (DATABASE_URL)" });
  }

  try {
    const rows = await sql`
      SELECT
        p.id AS product_id,
        p.title,
        array_agg(DISTINCT s.email ORDER BY s.email) AS emails,
        array_agg(DISTINCT s.telegram ORDER BY s.telegram) FILTER (WHERE s.telegram IS NOT NULL AND s.telegram <> '') AS telegrams,
        count(DISTINCT s.email) AS total,
        max(s.created_at) AS last_subscribed_at
      FROM product_watch_subscriptions s
      JOIN products p ON p.id = s.product_id
      WHERE s.active = true
      GROUP BY p.id, p.title
      ORDER BY p.title ASC
    `;

    const result = rows.map((row) => ({
      productId: row.product_id,
      title: row.title,
      emails: row.emails || [],
      telegrams: row.telegrams || [],
      total: Number(row.total) || 0,
      lastSubscribedAt: row.last_subscribed_at || null,
    }));

    return res.json(result);
  } catch (err) {
    console.error("Product watch list error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.post("/api/product-watch/subscribe", withSchema, async (req, res) => {
  if (!sql) {
    return res.status(503).json({ error: "Database not configured (DATABASE_URL)" });
  }

  const ip = clientIp(req);
  if (!checkSubscribeRateLimit(ip)) {
    return res.status(429).json({ error: "Too many requests. Try again later." });
  }

  try {
    const productId = String(req.body?.productId ?? "").trim();
    const bodyProductTitle = req.body?.productTitle ? String(req.body.productTitle).trim() : "";
    const email = normalizeEmail(req.body?.email);
    const telegram = req.body?.telegram ? String(req.body.telegram).trim() : null;

    if (!productId) {
      return res.status(400).json({ error: "Missing productId" });
    }
    if (!email || !isValidEmail(email)) {
      return res.status(400).json({ error: "Invalid email" });
    }
    if (req.body?.consent !== true) {
      return res.status(400).json({ error: "Нужно согласие на обработку персональных данных" });
    }

    const [product] = await sql`
      SELECT id, title
      FROM products
      WHERE id = ${productId}
    `;
    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }

    const token = crypto.randomUUID();
    const [subscription] = await sql`
      INSERT INTO product_watch_subscriptions (product_id, email, telegram, unsub_token, active, notified_at, pd_consent_at)
      VALUES (${productId}, ${email}, ${telegram}, ${token}, true, NULL, now())
      ON CONFLICT (product_id, email)
      DO UPDATE SET
        active = true,
        notified_at = NULL,
        pd_consent_at = now(),
        telegram = COALESCE(EXCLUDED.telegram, product_watch_subscriptions.telegram)
      RETURNING id, product_id, email, telegram, telegram_chat_id, active, created_at, notified_at
    `;

    // Письмо-подтверждение подписки отправляем через PHP-скрипт на хостинге.
    if (SUBSCRIBE_CONFIRM_URL && SUBSCRIBE_CONFIRM_SECRET) {
      // Берём название товара из тела запроса (фронтенд) с запасным вариантом из БД.
      const productTitle = bodyProductTitle || product.title || "товар";

      const params = new URLSearchParams({
        secret: SUBSCRIBE_CONFIRM_SECRET,
        email,
        product_title: productTitle,
        product_id: productId,
      });

      fetch(SUBSCRIBE_CONFIRM_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: params.toString(),
      }).catch((err) => {
        console.error("Subscribe confirmation email error:", err);
      });
    } else {
      console.warn("SUBSCRIBE_CONFIRM_URL or SUBSCRIBE_CONFIRM_SECRET is not set, skip subscribe confirmation email");
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error("Subscribe error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

// Рассылка в Telegram всем chat_id, привязанным к подпискам по товару
app.post("/api/product-watch/notify-telegram", requireAdmin, async (req, res) => {
  if (!sql) {
    return res.status(503).json({ error: "Database not configured (DATABASE_URL)" });
  }
  if (!TELEGRAM_BOT_TOKEN) {
    return res.status(503).json({ error: "Telegram bot is not configured" });
  }

  try {
    const productId = String(req.body?.productId ?? "").trim();
    const customText = req.body?.text ? String(req.body.text) : null;

    if (!productId) {
      return res.status(400).json({ error: "Missing productId" });
    }

    const [product] = await sql`
      SELECT id, title
      FROM products
      WHERE id = ${productId}
    `;
    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }

    const rows = await sql`
      SELECT DISTINCT telegram_chat_id
      FROM product_watch_subscriptions
      WHERE product_id = ${productId}
        AND active = true
        AND telegram_chat_id IS NOT NULL
    `;

    const chatIds = rows.map((r) => r.telegram_chat_id).filter(Boolean);
    if (!chatIds.length) {
      return res.status(200).json({ ok: true, sent: 0 });
    }

    const defaultText = `Здравствуйте! Это магазин «АNТИК.Детство».\nТовар «${product.title}», на который вы подписывались, снова в наличии.\n\nЕсли он актуален, напишите нам в ответ или оформите заказ на сайте.`;
    const text = customText && customText.trim().length > 0 ? customText : defaultText;

    let sent = 0;
    for (const chatId of chatIds) {
      await sendTelegramToChat(chatId, text);
      sent += 1;
    }

    return res.json({ ok: true, sent });
  } catch (err) {
    console.error("notify-telegram error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.get("/api/product-watch/unsubscribe/:token", async (req, res) => {
  if (!sql) {
    return res.status(503).send("Database not configured");
  }
  try {
    const token = String(req.params.token ?? "").trim();
    if (!token) return res.status(400).send("Missing token");

    const updated = await sql`
      UPDATE product_watch_subscriptions
      SET active = false
      WHERE unsub_token = ${token}
      RETURNING id
    `;

    if (!updated?.length) {
      return res.status(404).send("Subscription not found");
    }

    return res
      .status(200)
      .send(
        `<!doctype html><meta charset="utf-8"><title>Отписка</title><div style="font-family:system-ui,Segoe UI,Roboto,Arial;padding:24px">Вы отписались от уведомлений по этому товару.</div>`
      );
  } catch (err) {
    console.error("Unsubscribe error:", err);
    return res.status(500).send("Internal error");
  }
});

app.post("/api/upload", requireAdmin, imageUpload.single("file"), async (req, res) => {

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return res.status(503).json({
      error: "Storage not configured (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)",
    });
  }

  if (!req.file) {
    return res.status(400).json({ error: "Файл не передан" });
  }

  try {
    const subtype = req.file.mimetype.split("/")[1] ?? "jpg";
    const ext = subtype === "jpeg" ? "jpg" : subtype;
    const fileName = `products/${crypto.randomUUID()}.${ext}`;

    const { error: uploadError } = await supabase.storage
      .from(PRODUCT_IMAGES_BUCKET)
      .upload(fileName, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false,
      });

    if (uploadError) {
      console.error("Supabase upload error:", uploadError);
      return res.status(500).json({ error: uploadError.message || "Upload failed" });
    }

    const { data } = supabase.storage.from(PRODUCT_IMAGES_BUCKET).getPublicUrl(fileName);
    return res.json({ url: data.publicUrl });
  } catch (err) {
    console.error("Upload error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.get("/api/products", withSchema, async (_req, res) => {
  if (!sql) {
    return res.status(503).json({ error: "Database not configured (DATABASE_URL)" });
  }
  try {
    const rows = await sql`
      SELECT id, title, price, description, image, full_description, in_stock, category, is_glass, is_unbreakable, is_gift_set, created_at, updated_at
      FROM products
      ORDER BY in_stock DESC, created_at DESC NULLS LAST
    `;
    const products = rows.map(rowToProduct);
    return res.json(products);
  } catch (err) {
    console.error("Products GET error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.post("/api/products", withSchema, requireAdmin, async (req, res) => {
  if (!sql) {
    return res.status(503).json({ error: "Database not configured (DATABASE_URL)" });
  }
  try {
    const row = bodyToRow(req.body || {});
    const id = crypto.randomUUID();
    await sql`
      INSERT INTO products (id, title, price, description, image, full_description, in_stock, category, is_glass, is_unbreakable, is_gift_set, updated_at)
      VALUES (${id}, ${row.title}, ${row.price}, ${row.description}, ${row.image}, ${row.full_description}, ${row.in_stock}, ${row.category}, ${row.is_glass}, ${row.is_unbreakable}, ${row.is_gift_set}, now())
    `;
    const [inserted] = await sql`
      SELECT id, title, price, description, image, full_description, in_stock, category, is_glass, is_unbreakable, is_gift_set, created_at, updated_at
      FROM products WHERE id = ${id}
    `;
    return res.status(201).json(rowToProduct(inserted));
  } catch (err) {
    console.error("Products POST error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.get("/api/products/:id", withSchema, async (req, res) => {
  if (!sql) {
    return res.status(503).json({ error: "Database not configured (DATABASE_URL)" });
  }
  try {
    const { id } = req.params;
    const rows = await sql`
      SELECT id, title, price, description, image, full_description, in_stock, category, is_glass, is_unbreakable, is_gift_set, created_at, updated_at
      FROM products WHERE id = ${id}
    `;
    const row = rows[0];
    if (!row) return res.status(404).json({ error: "Product not found" });
    return res.json(rowToProduct(row));
  } catch (err) {
    console.error("Product GET error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.patch("/api/products/:id", withSchema, requireAdmin, async (req, res) => {
  if (!sql) {
    return res.status(503).json({ error: "Database not configured (DATABASE_URL)" });
  }
  try {
    const { id } = req.params;
    const [existing] = await sql`
      SELECT id, title, price, description, image, full_description, in_stock, category, is_glass, is_unbreakable, is_gift_set, created_at, updated_at
      FROM products WHERE id = ${id}
    `;
    if (!existing) return res.status(404).json({ error: "Product not found" });
    const currentBody = {
      title: existing.title,
      price: existing.price,
      description: existing.description,
      image: existing.image,
      fullDescription: existing.full_description ?? "",
      inStock: existing.in_stock,
      category: existing.category ?? "",
      isGlass: existing.is_glass ?? false,
      isUnbreakable: existing.is_unbreakable ?? false,
      isGiftSet: existing.is_gift_set ?? false,
    };
    const row = bodyToRow({ ...currentBody, ...(req.body || {}) });
    await sql`
      UPDATE products SET
        title = ${row.title},
        price = ${row.price},
        description = ${row.description},
        image = ${row.image},
        full_description = ${row.full_description},
        in_stock = ${row.in_stock},
        category = ${row.category},
        is_glass = ${row.is_glass},
        is_unbreakable = ${row.is_unbreakable},
        is_gift_set = ${row.is_gift_set},
        updated_at = now()
      WHERE id = ${id}
    `;
    const [updated] = await sql`
      SELECT id, title, price, description, image, full_description, in_stock, category, is_glass, is_unbreakable, is_gift_set, created_at, updated_at
      FROM products WHERE id = ${id}
    `;

    // Авто-уведомления: если было "нет в наличии", а стало "в наличии"
    if (existing.in_stock === false && updated?.in_stock === true) {
      notifyWatchersInStock({ id: updated.id, title: updated.title }).catch((err) => {
        console.error("notifyWatchersInStock error:", err);
      });
    }

    return res.json(rowToProduct(updated));
  } catch (err) {
    console.error("Product PATCH error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.delete("/api/products/:id", requireAdmin, async (req, res) => {
  if (!sql) {
    return res.status(503).json({ error: "Database not configured (DATABASE_URL)" });
  }
  try {
    const { id } = req.params;
    const deleted = await sql`DELETE FROM products WHERE id = ${id} RETURNING id`;
    if (!deleted?.length) return res.status(404).json({ error: "Product not found" });
    return res.status(204).end();
  } catch (err) {
    console.error("Product DELETE error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ error: "Файл слишком большой (макс. 5 МБ)" });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err?.message && req.path === "/api/upload") {
    return res.status(400).json({ error: err.message });
  }
  next(err);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ YooKassa proxy server is running on port ${PORT}`);
  console.log(`🌐 Accessible at http://localhost:${PORT} or http://<your-local-ip>:${PORT}`);
});

