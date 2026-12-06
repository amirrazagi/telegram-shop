-- ============================================================
-- Telegram Shop Bot — Cloudflare D1 Schema
-- Run once (remote):
--   npx wrangler d1 execute telegram-shop-bot --remote --file=schema.sql
-- Or paste this into: Cloudflare Dashboard > D1 > your DB > Console
-- ============================================================

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,          -- Telegram user ID
  username      TEXT,
  first_name    TEXT,
  last_name     TEXT,
  language_code TEXT DEFAULT 'fa',            -- 'fa' | 'en'
  is_blocked    INTEGER DEFAULT 0,
  created_at    TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at    TEXT DEFAULT CURRENT_TIMESTAMP,
  last_seen_at  TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS products (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name_fa         TEXT NOT NULL,
  name_en         TEXT NOT NULL,
  description_fa  TEXT DEFAULT '',
  description_en  TEXT DEFAULT '',
  price           INTEGER NOT NULL DEFAULT 0,  -- in Toman (تومان) / smallest unit you use
  image_url       TEXT DEFAULT '',
  stock           INTEGER DEFAULT 9999,
  is_active       INTEGER DEFAULT 1,
  created_at      TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,               -- Telegram user ID
  product_id  INTEGER NOT NULL,
  quantity    INTEGER NOT NULL DEFAULT 1,
  total_price INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | paid | cancelled
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (product_id) REFERENCES products(id)
);

CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(is_active);

-- Temporary multi-step state for admin flows (add product / broadcast)
CREATE TABLE IF NOT EXISTS user_state (
  user_id    INTEGER PRIMARY KEY,
  state      TEXT NOT NULL,                   -- 'add_product' | 'broadcast'
  step       INTEGER NOT NULL DEFAULT 0,
  data       TEXT DEFAULT '{}',               -- JSON
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

INSERT OR IGNORE INTO settings (key, value) VALUES ('shop_name_fa', 'فروشگاه من 🛍️');
INSERT OR IGNORE INTO settings (key, value) VALUES ('shop_name_en', 'My Shop 🛍️');

-- ---------------- Demo products (delete / edit anytime) ----------------
INSERT INTO products (name_fa, name_en, description_fa, description_en, price, image_url, stock, is_active) VALUES
  ('محصول نمونه ۱', 'Sample Product 1', 'توضیحات محصول نمونه یک. این محصول رو از پنل ادمین ویرایش یا حذف کن.', 'Description of sample product 1. Edit or delete it from the admin panel.', 100000, '', 100, 1),
  ('محصول نمونه ۲', 'Sample Product 2', 'توضیحات محصول نمونه دو.', 'Description of sample product 2.', 250000, '', 50, 1),
  ('خدمات مشاوره', 'Consulting Service', 'یک جلسه مشاوره آنلاین ۳۰ دقیقه‌ای.', 'A 30-minute online consulting session.', 500000, '', 9999, 1);
