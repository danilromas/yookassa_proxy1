import { sql } from "../products-db.js";

/**
 * Коллекции по умолчанию: заливаются в таблицу categories один раз,
 * если она пустая (чтобы сайт не остался без коллекций после обновления).
 */
export const DEFAULT_CATEGORIES = [
  { slug: "new-year", label: "Новогодние мотивы", description: "Классические сюжеты и блеск праздника" },
  { slug: "portal", label: "Портал чудес", description: "Сказочные персонажи из другого мира" },
  { slug: "morozovy", label: "Морозовы", description: "Снежная палитра, инеевые узоры и лёд" },
  { slug: "podremovy", label: "Подрёмовы", description: "Редкие подвески в стиле авторской мастерской" },
  { slug: "feast", label: "Новогодняя закуска", description: "Миниатюры праздничного стола и угощений" },
  { slug: "fairy-tale", label: "Сказочные мотивы", description: "Любимые герои русских сказок" },
  { slug: "heavenly", label: "Небесная фантазия", description: "Нежные пастельные тона и ангельские образы" },
  { slug: "mittens", label: "Варежка", description: "Уютные символы зимнего тепла" },
  { slug: "sports", label: "«В здоровом теле…»", description: "Динамичные фигурки о движении и спорте" },
  { slug: "animals", label: "Зверята в делах", description: "Лесные герои, занятые важными делами" },
  { slug: "sea", label: "Морские мотивы", description: "Глубины моря, раковины и жители океана" },
  { slug: "circus", label: "Шапито чудес", description: "Яркие цирковые персонажи и иллюзии" },
];

let schemaPromise = null;

async function createSchema() {
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT,
      phone TEXT,
      address TEXT,
      reset_token_hash TEXT,
      reset_expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_login_at TIMESTAMPTZ
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_number TEXT NOT NULL UNIQUE,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      email TEXT NOT NULL,
      full_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      delivery_method TEXT NOT NULL,
      address TEXT NOT NULL,
      address_lat DOUBLE PRECISION,
      address_lon DOUBLE PRECISION,
      comment TEXT,
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      total NUMERIC(10,2) NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending_payment',
      status_history JSONB NOT NULL DEFAULT '[]'::jsonb,
      payment_id TEXT,
      payment_status TEXT,
      tracking_number TEXT,
      admin_note TEXT,
      paid_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_orders_user ON orders (user_id, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_orders_created ON orders (created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_orders_payment ON orders (payment_id)`;

  await sql`
    CREATE TABLE IF NOT EXISTS categories (
      slug TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      image TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;

  // Время согласия на обработку персональных данных (152-ФЗ).
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS pd_consent_at TIMESTAMPTZ`;
  await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pd_consent_at TIMESTAMPTZ`;
  await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_cost NUMERIC(10,2) NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cdek JSONB`;
  // Подарочный набор едет в большой коробке: для СДЭК считается как 3 игрушки.
  await sql`ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS is_gift_set BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE IF EXISTS product_watch_subscriptions ADD COLUMN IF NOT EXISTS pd_consent_at TIMESTAMPTZ`;

  const [{ count }] = await sql`SELECT count(*)::int AS count FROM categories`;
  if (count === 0) {
    for (let i = 0; i < DEFAULT_CATEGORIES.length; i += 1) {
      const c = DEFAULT_CATEGORIES[i];
      await sql`
        INSERT INTO categories (slug, label, description, sort_order)
        VALUES (${c.slug}, ${c.label}, ${c.description}, ${(i + 1) * 10})
        ON CONFLICT (slug) DO NOTHING
      `;
    }
  }
}

/** Создаёт недостающие таблицы один раз за жизнь процесса (идемпотентно). */
export function ensureSchema() {
  if (!sql) return Promise.reject(new Error("Database not configured (DATABASE_URL)"));
  if (!schemaPromise) {
    schemaPromise = createSchema().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

/** Express middleware: гарантирует, что схема создана, иначе 503. */
export async function withSchema(_req, res, next) {
  try {
    await ensureSchema();
    next();
  } catch (err) {
    console.error("ensureSchema error:", err);
    res.status(503).json({ error: "Database not available" });
  }
}
