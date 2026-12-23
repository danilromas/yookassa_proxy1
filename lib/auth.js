import { createHmac, randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);

const { AUTH_SECRET, ADMIN_API_SECRET, ADMIN_PASSWORD } = process.env;

/** Секрет подписи токенов: отдельный AUTH_SECRET или, если его нет, ADMIN_API_SECRET. */
const TOKEN_SECRET = AUTH_SECRET || ADMIN_API_SECRET || "";

const USER_TOKEN_TTL_SEC = 60 * 60 * 24 * 30; // 30 дней
const ADMIN_TOKEN_TTL_SEC = 60 * 60 * 12; // 12 часов

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function isAuthConfigured() {
  return Boolean(TOKEN_SECRET);
}

export function signToken(payload, ttlSec) {
  if (!TOKEN_SECRET) throw new Error("AUTH_SECRET is not configured");
  const body = b64url(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  const sig = createHmac("sha256", TOKEN_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyToken(token) {
  if (!TOKEN_SECRET || !token || typeof token !== "string") return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = createHmac("sha256", TOKEN_SECRET).update(body).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload?.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function signUserToken(userId) {
  return signToken({ sub: userId, role: "user" }, USER_TOKEN_TTL_SEC);
}

export function signAdminToken() {
  return signToken({ sub: "admin", role: "admin" }, ADMIN_TOKEN_TTL_SEC);
}

function bearer(req) {
  const header = req.headers["authorization"];
  if (typeof header !== "string") return null;
  const [type, value] = header.split(" ");
  return type?.toLowerCase() === "bearer" && value ? value.trim() : null;
}

/** Пароль админки проверяется только на сервере (ADMIN_PASSWORD на Vercel). */
export function checkAdminPassword(password) {
  if (!ADMIN_PASSWORD) return false;
  return safeEqual(password ?? "", ADMIN_PASSWORD);
}

export function isAdminLoginConfigured() {
  return Boolean(ADMIN_PASSWORD && TOKEN_SECRET);
}

/**
 * Доступ админа: токен после входа по паролю (Authorization: Bearer …)
 * или X-Admin-Secret (для скриптов/старых клиентов).
 */
export function requireAdmin(req, res, next) {
  const payload = verifyToken(bearer(req));
  if (payload?.role === "admin") return next();

  const header = req.headers["x-admin-secret"];
  if (ADMIN_API_SECRET && header && safeEqual(header, ADMIN_API_SECRET)) return next();

  if (!ADMIN_API_SECRET && !isAdminLoginConfigured()) {
    return res.status(503).json({ error: "Admin API not configured" });
  }
  return res.status(401).json({ error: "Unauthorized" });
}

/** Требует токен пользователя, кладёт id в req.userId. */
export function requireUser(req, res, next) {
  const payload = verifyToken(bearer(req));
  if (payload?.role === "user" && payload.sub) {
    req.userId = payload.sub;
    return next();
  }
  return res.status(401).json({ error: "Требуется вход в личный кабинет" });
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(String(password), salt, 64);
  return `scrypt$${salt.toString("hex")}$${Buffer.from(hash).toString("hex")}`;
}

export async function verifyPassword(password, stored) {
  if (!stored || typeof stored !== "string") return false;
  const [algo, saltHex, hashHex] = stored.split("$");
  if (algo !== "scrypt" || !saltHex || !hashHex) return false;
  const hash = await scryptAsync(String(password), Buffer.from(saltHex, "hex"), 64);
  const expected = Buffer.from(hashHex, "hex");
  const actual = Buffer.from(hash);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function newResetToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: sha256(token) };
}

export function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

/** Простой лимит запросов в памяти процесса. */
export function makeRateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const entry = hits.get(key) ?? { count: 0, resetAt: now + windowMs };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + windowMs;
    }
    entry.count += 1;
    hits.set(key, entry);
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
    }
    return entry.count <= max;
  };
}
