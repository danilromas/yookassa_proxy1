import { sql } from "../products-db.js";
import { withSchema } from "./schema.js";
import { requireAdmin } from "./auth.js";

const TRANSLIT = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
  х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

export function slugify(value) {
  return String(value ?? "")
    .toLowerCase()
    .split("")
    .map((ch) => (TRANSLIT[ch] !== undefined ? TRANSLIT[ch] : ch))
    .join("")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function toDto(row, productCount) {
  return {
    slug: row.slug,
    label: row.label,
    description: row.description ?? "",
    image: row.image ?? "",
    sortOrder: row.sort_order ?? 0,
    ...(productCount !== undefined ? { productCount } : {}),
  };
}

export function registerCategoryRoutes(app) {
  app.get("/api/categories", withSchema, async (_req, res) => {
    try {
      const rows = await sql`
        SELECT c.*, (SELECT count(*)::int FROM products p WHERE p.category = c.slug) AS product_count
        FROM categories c
        ORDER BY c.sort_order ASC, c.label ASC
      `;
      return res.json(rows.map((r) => toDto(r, r.product_count)));
    } catch (err) {
      console.error("Categories GET error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  app.post("/api/categories", withSchema, requireAdmin, async (req, res) => {
    try {
      const label = String(req.body?.label ?? "").trim().slice(0, 120);
      if (!label) return res.status(400).json({ error: "Укажите название коллекции" });
      const slug = slugify(req.body?.slug || label);
      if (!slug) return res.status(400).json({ error: "Не удалось составить адрес коллекции — задайте его латиницей" });
      const description = String(req.body?.description ?? "").trim().slice(0, 1000);
      const image = String(req.body?.image ?? "");
      const [{ max }] = await sql`SELECT COALESCE(max(sort_order), 0)::int AS max FROM categories`;
      const sortOrder = Number.isFinite(Number(req.body?.sortOrder)) && req.body?.sortOrder !== ""
        ? Number(req.body.sortOrder)
        : max + 10;
      const rows = await sql`
        INSERT INTO categories (slug, label, description, image, sort_order)
        VALUES (${slug}, ${label}, ${description}, ${image}, ${sortOrder})
        ON CONFLICT (slug) DO NOTHING
        RETURNING *
      `;
      if (!rows.length) return res.status(409).json({ error: `Коллекция с адресом «${slug}» уже есть` });
      return res.status(201).json(toDto(rows[0], 0));
    } catch (err) {
      console.error("Categories POST error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  app.patch("/api/categories/:slug", withSchema, requireAdmin, async (req, res) => {
    try {
      const [existing] = await sql`SELECT * FROM categories WHERE slug = ${req.params.slug}`;
      if (!existing) return res.status(404).json({ error: "Коллекция не найдена" });
      const body = req.body ?? {};
      const label = body.label !== undefined ? String(body.label).trim().slice(0, 120) : existing.label;
      if (!label) return res.status(400).json({ error: "Укажите название коллекции" });
      const description =
        body.description !== undefined ? String(body.description).trim().slice(0, 1000) : existing.description;
      const image = body.image !== undefined ? String(body.image ?? "") : existing.image;
      const sortOrder =
        body.sortOrder !== undefined && Number.isFinite(Number(body.sortOrder))
          ? Number(body.sortOrder)
          : existing.sort_order;
      const [updated] = await sql`
        UPDATE categories SET label = ${label}, description = ${description}, image = ${image},
          sort_order = ${sortOrder}, updated_at = now()
        WHERE slug = ${existing.slug}
        RETURNING *
      `;
      return res.json(toDto(updated));
    } catch (err) {
      console.error("Categories PATCH error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });

  /** Удаление коллекции: товары остаются, но теряют привязку к коллекции. */
  app.delete("/api/categories/:slug", withSchema, requireAdmin, async (req, res) => {
    try {
      const slug = String(req.params.slug);
      await sql`UPDATE products SET category = NULL, updated_at = now() WHERE category = ${slug}`;
      const deleted = await sql`DELETE FROM categories WHERE slug = ${slug} RETURNING slug`;
      if (!deleted.length) return res.status(404).json({ error: "Коллекция не найдена" });
      return res.status(204).end();
    } catch (err) {
      console.error("Categories DELETE error:", err);
      return res.status(500).json({ error: "Внутренняя ошибка сервера" });
    }
  });
}
