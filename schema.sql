-- ============================================================
-- Telegram Shop Bot v2 — Cloudflare D1 Schema
-- Run once (remote):
--   npm run db:remote
-- Or locally:
--   npm run db:local
-- Upgrading an existing v1 database? Run:
--   npm run db:migrate:remote
-- ============================================================

CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY,          -- Telegram user ID
  username        TEXT DEFAULT '',
  first_name      TEXT DEFAULT '',
  last_name       TEXT DEFAULT '',
  language_code   TEXT NOT NULL DEFAULT 'fa',   -- 'fa' | 'en'
  lang_selected   INTEGER NOT NULL DEFAULT 0,   -- 1 once user explicitly chose a language
  visit_count     INTEGER NOT NULL DEFAULT 1,   -- 1 only on initial insert (atomic new-user detection)
  wallet_balance  INTEGER NOT NULL DEFAULT 0,   -- wallet balance in shop currency
  referred_by     INTEGER,                      -- Telegram ID of referrer
  is_blocked      INTEGER NOT NULL DEFAULT 0,   -- 1 if user blocked the bot (Telegram 403)
  is_banned       INTEGER NOT NULL DEFAULT 0,   -- 1 if admin banned the user
  created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (referred_by) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS categories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name_fa    TEXT NOT NULL,
  name_en    TEXT NOT NULL,
  icon       TEXT DEFAULT '📂',
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS products (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id     INTEGER,                      -- nullable FK to categories.id
  name_fa         TEXT NOT NULL,
  name_en         TEXT NOT NULL,
  description_fa  TEXT DEFAULT '',
  description_en  TEXT DEFAULT '',
  price           INTEGER NOT NULL DEFAULT 0,   -- in shop currency (e.g. Toman)
  image_url        TEXT DEFAULT '',              -- https:// URL or Telegram photo file_id
  stock            INTEGER NOT NULL DEFAULT 9999,
  min_qty          INTEGER NOT NULL DEFAULT 1,   -- minimum purchase quantity (>= 1)
  duration_enabled INTEGER NOT NULL DEFAULT 0,   -- 1 = show/apply usage duration (1..30 days)
  duration_days    INTEGER NOT NULL DEFAULT 30,  -- usage duration in days (1..30)
  is_active        INTEGER NOT NULL DEFAULT 1,
  is_system        INTEGER NOT NULL DEFAULT 0,   -- 1 = internal hidden placeholder (e.g. VPN orders FK)
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- VPN servers (for custom volume/duration paid plans) & global instant test server pool
CREATE TABLE IF NOT EXISTS vpn_servers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name_fa        TEXT NOT NULL,
  name_en        TEXT NOT NULL,
  flag           TEXT DEFAULT '🌐',
  description_fa TEXT DEFAULT '',
  description_en TEXT DEFAULT '',
  server_type    TEXT NOT NULL DEFAULT 'volume', -- volume | unlimited (legacy; retired) | tunnel (active unlimited plans)
  price_per_user_month INTEGER NOT NULL DEFAULT 0, -- unlimited plan price per user per month
  price_per_gb   INTEGER NOT NULL DEFAULT 3000,
  price_per_day  INTEGER NOT NULL DEFAULT 0,
  base_price     INTEGER NOT NULL DEFAULT 0,
  min_gb         INTEGER NOT NULL DEFAULT 1,
  max_gb         INTEGER NOT NULL DEFAULT 1000,
  min_days       INTEGER NOT NULL DEFAULT 1,
  max_days       INTEGER NOT NULL DEFAULT 30,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  is_active      INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vpn_test_links (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id         INTEGER,                    -- NULL = shared pool for all VPN servers; <id> = dedicated server pool
  link              TEXT NOT NULL,
  is_used           INTEGER NOT NULL DEFAULT 0,
  used_by           INTEGER,
  used_at           TEXT,
  used_date         TEXT,                       -- YYYY-MM-DD (IRST UTC+03:30) for 1/day/server guard
  claimed_server_id INTEGER,                    -- 0 = direct, or vpn_servers.id claimed by user
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS orders (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           INTEGER NOT NULL,           -- Telegram user ID
  product_id        INTEGER NOT NULL,
  vpn_server_id     INTEGER,                    -- nullable: set for VPN orders
  vpn_gb            INTEGER NOT NULL DEFAULT 0, -- 1..1000 for volume VPN orders
  vpn_months        INTEGER NOT NULL DEFAULT 0, -- 1..3 months for unlimited VPN orders
  vpn_users         INTEGER NOT NULL DEFAULT 0, -- 1..3 users for unlimited VPN orders
  quantity          INTEGER NOT NULL DEFAULT 1,
  duration_days     INTEGER NOT NULL DEFAULT 0, -- snapshot of product duration (0 = none, 1..30)
  total_price       INTEGER NOT NULL DEFAULT 0,
  payment_method    TEXT NOT NULL DEFAULT 'manual', -- 'wallet' | 'manual'
  status            TEXT NOT NULL DEFAULT 'pending', -- pending | paid | cancelled
  nonce             TEXT,                       -- idempotency key to prevent duplicate clicks
  referral_rewarded INTEGER NOT NULL DEFAULT 0, -- 1 once referrer commission was paid
  refunded          INTEGER NOT NULL DEFAULT 0, -- 1 once wallet refund was issued
  delivery_count    INTEGER NOT NULL DEFAULT 0, -- number of items/files delivered manually
  delivered_at      TEXT,                       -- last manual delivery timestamp
  receipt_file_id   TEXT NOT NULL DEFAULT '',   -- Telegram file_id for card-transfer receipt photo
  receipt_text      TEXT NOT NULL DEFAULT '',   -- receipt tracking code or note
  is_archived       INTEGER NOT NULL DEFAULT 0, -- 1 = moved to archive
  archive_batch_id  INTEGER,                    -- archive_batches.id
  archived_at       TEXT,                       -- archive timestamp
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS referrals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id      INTEGER NOT NULL,
  referred_id      INTEGER NOT NULL UNIQUE,     -- guarantees each user can be referred only once
  signup_bonus     INTEGER NOT NULL DEFAULT 0,
  total_commission INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (referrer_id) REFERENCES users(id),
  FOREIGN KEY (referred_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  type          TEXT NOT NULL,                  -- topup | order_payment | order_refund | referral_bonus | referral_commission | admin_credit | admin_debit
  amount        INTEGER NOT NULL,               -- positive = credit, negative = debit
  balance_after INTEGER NOT NULL DEFAULT 0,
  ref_id        INTEGER,                        -- order_id / topup_id / referred_user_id
  note          TEXT DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS topup_requests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL,
  amount          INTEGER NOT NULL,
  receipt_file_id TEXT DEFAULT '',              -- Telegram photo file_id
  receipt_text    TEXT DEFAULT '',              -- tracking code / note / caption
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  reviewed_by     INTEGER,
  reviewed_at     TEXT,
  is_archived     INTEGER NOT NULL DEFAULT 0,   -- 1 = moved to archive (receipt photo kept)
  archive_batch_id INTEGER,                     -- archive_batches.id
  archived_at     TEXT,                         -- archive timestamp
  created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- Archive batches created whenever admin resets orders / receipts
CREATE TABLE IF NOT EXISTS archive_batches (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  scope                 TEXT NOT NULL DEFAULT 'both', -- both | orders | topups
  orders_count          INTEGER NOT NULL DEFAULT 0,
  orders_paid_count     INTEGER NOT NULL DEFAULT 0,
  orders_paid_sum       INTEGER NOT NULL DEFAULT 0,
  topups_count          INTEGER NOT NULL DEFAULT 0,
  topups_approved_count INTEGER NOT NULL DEFAULT 0,
  topups_approved_sum   INTEGER NOT NULL DEFAULT 0,
  receipt_photos_count  INTEGER NOT NULL DEFAULT 0,
  created_by            INTEGER,
  created_at            TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Temporary multi-step state for user & admin flows
CREATE TABLE IF NOT EXISTS user_state (
  user_id    INTEGER PRIMARY KEY,
  state      TEXT NOT NULL,
  step       INTEGER NOT NULL DEFAULT 0,
  data       TEXT DEFAULT '{}',                 -- JSON
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Customer testimonials managed from the admin panel (Telegram photo file IDs)
CREATE TABLE IF NOT EXISTS testimonials (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  photo_file_id TEXT NOT NULL,
  caption       TEXT NOT NULL DEFAULT '',
  created_by    INTEGER,
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Dynamic shop settings (all editable from Admin Panel)
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- ---------------- Indexes ----------------
CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by);
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_blocked, is_banned);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(is_active);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id, is_active);
CREATE INDEX IF NOT EXISTS idx_categories_sort ON categories(is_active, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_vpn_servers_sort ON vpn_servers(is_active, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_vpn_test_pool_v2 ON vpn_test_links(is_used, server_id, id ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vpn_test_daily_srv ON vpn_test_links(used_by, used_date, claimed_server_id) WHERE used_by IS NOT NULL AND used_date IS NOT NULL AND claimed_server_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_archive ON orders(is_archived, archive_batch_id, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_nonce ON orders(nonce) WHERE nonce IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_topup_archive ON topup_requests(is_archived, archive_batch_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_wallet_tx_user ON wallet_transactions(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_topup_status ON topup_requests(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_topup_user ON topup_requests(user_id, id DESC);

-- ---------------- Default settings (idempotent) ----------------
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('shop_name_fa', 'فروشگاه من 🛍️'),
  ('shop_name_en', 'My Shop 🛍️'),
  ('currency_fa', 'تومان'),
  ('currency_en', 'Toman'),
  ('welcome_fa', ''),
  ('welcome_en', ''),
  ('about_fa', ''),
  ('about_en', ''),
  ('help_fa', ''),
  ('help_en', ''),
  ('support_fa', ''),
  ('support_en', ''),
  ('wallet_enabled', '1'),
  ('manual_order_enabled', '1'),
  ('payment_card', ''),
  ('payment_card_holder', ''),
  ('topup_info_fa', ''),
  ('topup_info_en', ''),
  ('min_topup', '10000'),
  ('topup_presets', '50000,100000,250000,500000'),
  ('referral_enabled', '1'),
  ('referral_bonus', '5000'),
  ('referral_commission_percent', '5'),
  ('referral_text_fa', ''),
  ('referral_text_en', ''),
  ('page_size', '5'),
  ('vpn_enabled', '1'),
  ('vpn_test_enabled', '1'),
  ('vpn_test_info_fa', ''),
  ('vpn_test_info_en', ''),
  ('maintenance_mode', '0'),
  ('maintenance_fa', ''),
  ('maintenance_en', '');

-- ---------------- Demo products (inserted ONLY when table is empty) ----------------
INSERT INTO products (name_fa, name_en, description_fa, description_en, price, image_url, stock, is_active)
SELECT name_fa, name_en, description_fa, description_en, price, image_url, stock, is_active
FROM (
  SELECT
    'محصول نمونه ۱' AS name_fa,
    'Sample Product 1' AS name_en,
    'توضیحات محصول نمونه یک. این محصول رو از پنل ادمین ویرایش یا حذف کن.' AS description_fa,
    'Description of sample product 1. Edit or delete it from the admin panel.' AS description_en,
    100000 AS price,
    '' AS image_url,
    100 AS stock,
    1 AS is_active
  UNION ALL
  SELECT
    'محصول نمونه ۲',
    'Sample Product 2',
    'توضیحات محصول نمونه دو.',
    'Description of sample product 2.',
    250000,
    '',
    50,
    1
  UNION ALL
  SELECT
    'خدمات مشاوره',
    'Consulting Service',
    'یک جلسه مشاوره آنلاین ۳۰ دقیقه‌ای.',
    'A 30-minute online consulting session.',
    500000,
    '',
    9999,
    1
)
WHERE NOT EXISTS (SELECT 1 FROM products);
