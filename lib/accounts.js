import { sql } from "../products-db.js";
import { withSchema } from "./schema.js";
import {
  checkAdminPassword,
  hashPassword,
  isAdminLoginConfigured,
  isAuthConfigured,
  makeRateLimiter,
  newResetToken,
  requireAdmin,
  requireUser,
  sha256,
  signAdminToken,
  signUserToken,
  verifyPassword,
} from "./auth.js";
import { emailLayout, escapeHtml, sendEmail } from "./mailer.js";

const SITE_URL = String(process.env.PUBLIC_SITE_URL || "https://antikdetstvo.ru").replace(/\/$/, "");

const loginLimiter = makeRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const registerLimiter = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 10 });
const forgotLimiter = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 5 });
const adminLoginLimiter = makeRateLimiter({ windowMs: 15 * 60 * 1000, max: 8 });

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") return forwarded.split(",")[0].trim();
  return req.socket?.remoteAddress ?? "unknown";
}

function normalizeEmail(value) {
  return String(value ?? "").trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 200;
}

function validatePassword(password) {
  const value = String(password ?? "");
  if (value.length < 8) return "Пароль должен быть не короче 8 символов";
  if (value.length > 200) return "Слишком длинный пароль";
  return null;
}

function normalizePhone(value) {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("8")) digits = `7${digits.slice(1)}`;
  return digits;
}

export function userToDto(row) {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name ?? "",
    phone: row.phone ?? "",
    address: row.address ?? "",
    createdAt: row.created_at,
  };
}

function authGuard(res) {
  if (!isAuthConfigured()) {
    res.status(503).json({ error: "Авторизация не настроена на сервере (AUTH_SECRET)" });
    return false;
  }
  return true;
}

export function registerAccountRoutes(app) {
  app.post("/api/auth/register", withSchema, async (req, res) => {
    if (!authGuard(res)) return;
    if (!registerLimiter(clientIp(req))) {
      return res.status(429).json({ error: "Слишком много попыток, попробуйте позже" });
    }
    try {
      const email = normalizeEmail(req.body?.email);
      if (!isValidEmail(email)) return res.status(400).json({ error: "Введите корректный e-mail" });
      const passwordError = validatePassword(req.body?.password);
      if (passwordError) return res.status(400).json({ error: passwordError });
      if (req.body?.consent !== true) {
        return res.status(400).json({ error: "Нужно согласие на обработку персональных данных" });
      }
      const fullName = String(req.body?.fullName ?? "").trim().slice(0, 120) || null;
      const phone = normalizePhone(req.body?.phone) || null;

      const passwordHash = await hashPassword(req.body.password);
      const rows = await sql`
        INSERT INTO users (email, password_hash, full_name, phone, pd_consent_at, last_login_at)
        VALUES (${email}, ${passwordHash}, ${fullName}, ${phone}, now(), now())
        ON CONFLICT (email) DO NOTHING
        RETURNING *
      `;
      if (!rows.length) {
        return res.status(409).json({ error: "Пользователь с таким e-mail уже зарегистрирован — войдите" });
      }
      const user = rows[0];
      return res.status(201).json({ token: signUserToken(user.id), user: userToDto(user) });
    } catch (err) {
      console.error("Register error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  app.post("/api/auth/login", withSchema, async (req, res) => {
    if (!authGuard(res)) return;
    const email = normalizeEmail(req.body?.email);
    if (!loginLimiter(`${clientIp(req)}|${email}`)) {
      return res.status(429).json({ error: "Слишком много попыток входа, подождите 15 минут" });
    }
    try {
      const [user] = await sql`SELECT * FROM users WHERE email = ${email}`;
      const ok = user ? await verifyPassword(req.body?.password ?? "", user.password_hash) : false;
      if (!user || !ok) return res.status(401).json({ error: "Неверный e-mail или пароль" });
      await sql`UPDATE users SET last_login_at = now() WHERE id = ${user.id}`;
      return res.json({ token: signUserToken(user.id), user: userToDto(user) });
    } catch (err) {
      console.error("Login error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  app.get("/api/auth/me", withSchema, requireUser, async (req, res) => {
    const [user] = await sql`SELECT * FROM users WHERE id = ${req.userId}`;
    if (!user) return res.status(401).json({ error: "Пользователь не найден" });
    return res.json(userToDto(user));
  });

  app.patch("/api/auth/me", withSchema, requireUser, async (req, res) => {
    try {
      const body = req.body ?? {};
      const fullName = String(body.fullName ?? "").trim().slice(0, 120);
      const phone = normalizePhone(body.phone);
      if (phone && (phone.length !== 11 || !phone.startsWith("7"))) {
        return res.status(400).json({ error: "Телефон должен содержать 11 цифр и начинаться с +7" });
      }
      const address = String(body.address ?? "").trim().slice(0, 400);
      const [user] = await sql`
        UPDATE users SET full_name = ${fullName || null}, phone = ${phone || null},
          address = ${address || null}, updated_at = now()
        WHERE id = ${req.userId}
        RETURNING *
      `;
      if (!user) return res.status(401).json({ error: "Пользователь не найден" });
      return res.json(userToDto(user));
    } catch (err) {
      console.error("Profile update error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  app.post("/api/auth/change-password", withSchema, requireUser, async (req, res) => {
    try {
      const [user] = await sql`SELECT * FROM users WHERE id = ${req.userId}`;
      if (!user) return res.status(401).json({ error: "Пользователь не найден" });
      if (!(await verifyPassword(req.body?.currentPassword ?? "", user.password_hash))) {
        return res.status(400).json({ error: "Текущий пароль указан неверно" });
      }
      const passwordError = validatePassword(req.body?.newPassword);
      if (passwordError) return res.status(400).json({ error: passwordError });
      const hash = await hashPassword(req.body.newPassword);
      await sql`UPDATE users SET password_hash = ${hash}, updated_at = now() WHERE id = ${user.id}`;
      return res.json({ ok: true });
    } catch (err) {
      console.error("Change password error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  /** Ссылка для сброса пароля на почту. Ответ всегда одинаковый, чтобы не раскрывать, есть ли такой e-mail. */
  app.post("/api/auth/forgot-password", withSchema, async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    if (!forgotLimiter(clientIp(req))) {
      return res.status(429).json({ error: "Слишком много запросов, попробуйте позже" });
    }
    const reply = { ok: true, message: "Если такой e-mail зарегистрирован, мы отправили на него ссылку для смены пароля." };
    try {
      if (!isValidEmail(email)) return res.json(reply);
      const [user] = await sql`SELECT id, email, full_name FROM users WHERE email = ${email}`;
      if (!user) return res.json(reply);
      const { token, hash } = newResetToken();
      await sql`
        UPDATE users SET reset_token_hash = ${hash}, reset_expires_at = now() + interval '1 hour'
        WHERE id = ${user.id}
      `;
      const link = `${SITE_URL}/#/account?reset=${encodeURIComponent(token)}`;
      await sendEmail({
        to: user.email,
        subject: "Смена пароля — АNТИК.Детство",
        text: `Здравствуйте!\n\nЧтобы задать новый пароль, откройте ссылку (действует 1 час):\n${link}\n\nЕсли вы не запрашивали смену пароля, просто проигнорируйте письмо.`,
        html: emailLayout(
          "Смена пароля",
          `<p>Здравствуйте${user.full_name ? `, ${escapeHtml(user.full_name)}` : ""}!</p>
           <p>Чтобы задать новый пароль, нажмите на ссылку (она действует 1 час):</p>
           <p><a href="${link}" style="color:#7a2e2e;font-weight:bold">Задать новый пароль</a></p>
           <p style="color:#8a7f76;font-size:13px">Если вы не запрашивали смену пароля, просто проигнорируйте это письмо.</p>`
        ),
      });
      return res.json(reply);
    } catch (err) {
      console.error("Forgot password error:", err);
      return res.json(reply);
    }
  });

  app.post("/api/auth/reset-password", withSchema, async (req, res) => {
    if (!authGuard(res)) return;
    try {
      const token = String(req.body?.token ?? "");
      const passwordError = validatePassword(req.body?.password);
      if (passwordError) return res.status(400).json({ error: passwordError });
      if (!token) return res.status(400).json({ error: "Ссылка недействительна" });
      const [user] = await sql`
        SELECT * FROM users WHERE reset_token_hash = ${sha256(token)} AND reset_expires_at > now()
      `;
      if (!user) return res.status(400).json({ error: "Ссылка устарела или уже использована — запросите новую" });
      const hash = await hashPassword(req.body.password);
      const [updated] = await sql`
        UPDATE users SET password_hash = ${hash}, reset_token_hash = NULL, reset_expires_at = NULL,
          updated_at = now(), last_login_at = now()
        WHERE id = ${user.id}
        RETURNING *
      `;
      return res.json({ token: signUserToken(updated.id), user: userToDto(updated) });
    } catch (err) {
      console.error("Reset password error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  // ----- Админка -----

  /** Вход в админку: пароль проверяется на сервере (ADMIN_PASSWORD), в сборку фронта он не попадает. */
  app.post("/api/admin/login", (req, res) => {
    if (!isAdminLoginConfigured()) {
      return res.status(503).json({ error: "На сервере не заданы ADMIN_PASSWORD и AUTH_SECRET" });
    }
    if (!adminLoginLimiter(clientIp(req))) {
      return res.status(429).json({ error: "Слишком много попыток, подождите 15 минут" });
    }
    if (!checkAdminPassword(String(req.body?.password ?? ""))) {
      return res.status(401).json({ error: "Неверный пароль" });
    }
    return res.json({ token: signAdminToken() });
  });

  app.get("/api/admin/check", requireAdmin, (_req, res) => res.json({ ok: true }));

  app.get("/api/admin/users", withSchema, requireAdmin, async (_req, res) => {
    try {
      const rows = await sql`
        SELECT u.id, u.email, u.full_name, u.phone, u.address, u.created_at, u.last_login_at, u.pd_consent_at,
          count(o.id)::int AS orders_count,
          COALESCE(sum(o.total) FILTER (WHERE o.status NOT IN ('pending_payment', 'cancelled')), 0) AS paid_total
        FROM users u
        LEFT JOIN orders o ON o.user_id = u.id
        GROUP BY u.id
        ORDER BY u.created_at DESC
        LIMIT 2000
      `;
      return res.json(
        rows.map((r) => ({
          ...userToDto(r),
          lastLoginAt: r.last_login_at,
          consentAt: r.pd_consent_at,
          ordersCount: r.orders_count,
          paidTotal: Number(r.paid_total) || 0,
        }))
      );
    } catch (err) {
      console.error("Admin users error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });
}
