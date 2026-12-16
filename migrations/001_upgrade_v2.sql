-- ============================================================
-- Migration: v1 -> v2 (existing Cloudflare D1 databases)
-- Adds profile/referral, wallet, topup_requests, order idempotency
-- Run once:
--   npm run db:migrate:remote
-- ============================================================

-- Users additions
ALTER TABLE users ADD COLUMN lang_selected INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN visit_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN wallet_balance INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN referred_by INTEGER;
ALTER TABLE users ADD COLUMN is_banned INTEGER NOT NULL DEFAULT 0;

-- Mark pre-existing v1 users as returning users
UPDATE users SET lang_selected = 1, visit_count = 2 WHERE visit_count = 1;

-- Categories (shop sections)
CREATE TABLE IF NOT EXISTS categories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name_fa    TEXT NOT NULL,
  name_en    TEXT NOT NULL,
  icon       TEXT DEFAULT '📂',
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Products additions
ALTER TABLE products ADD COLUMN category_id INTEGER;
ALTER TABLE products ADD COLUMN min_qty INTEGER NOT NULL DEFAULT 1;
ALTER TABLE products ADD COLUMN duration_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN duration_days INTEGER NOT NULL DEFAULT 30;
ALTER TABLE products ADD COLUMN is_system INTEGER NOT NULL DEFAULT 0;

-- VPN servers & global instant test server pool
CREATE TABLE IF NOT EXISTS vpn_servers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name_fa        TEXT NOT NULL,
  name_en        TEXT NOT NULL,
  flag           TEXT DEFAULT '🌐',
  description_fa TEXT DEFAULT '',
  description_en TEXT DEFAULT '',
  server_type    TEXT NOT NULL DEFAULT 'volume',
  price_per_user_month INTEGER NOT NULL DEFAULT 0,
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
  server_id         INTEGER,
  link              TEXT NOT NULL,
  is_used           INTEGER NOT NULL DEFAULT 0,
  used_by           INTEGER,
  used_at           TEXT,
  used_date         TEXT,
  claimed_server_id INTEGER,
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Orders additions (note: SQLite ALTER TABLE forbids non-constant CURRENT_TIMESTAMP default)
ALTER TABLE orders ADD COLUMN vpn_server_id INTEGER;
ALTER TABLE orders ADD COLUMN vpn_gb INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN vpn_months INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN vpn_users INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN duration_days INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE orders ADD COLUMN nonce TEXT;
ALTER TABLE orders ADD COLUMN referral_rewarded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN refunded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN delivery_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN delivered_at TEXT;
ALTER TABLE orders ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN archive_batch_id INTEGER;
ALTER TABLE orders ADD COLUMN archived_at TEXT;
ALTER TABLE orders ADD COLUMN updated_at TEXT;

UPDATE orders SET updated_at = created_at WHERE updated_at IS NULL;

-- New tables
CREATE TABLE IF NOT EXISTS referrals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id      INTEGER NOT NULL,
  referred_id      INTEGER NOT NULL UNIQUE,
  signup_bonus     INTEGER NOT NULL DEFAULT 0,
  total_commission INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (referrer_id) REFERENCES users(id),
  FOREIGN KEY (referred_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  type          TEXT NOT NULL,
  amount        INTEGER NOT NULL,
  balance_after INTEGER NOT NULL DEFAULT 0,
  ref_id        INTEGER,
  note          TEXT DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS topup_requests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL,
  amount          INTEGER NOT NULL,
  receipt_file_id TEXT DEFAULT '',
  receipt_text    TEXT DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending',
  reviewed_by     INTEGER,
  reviewed_at     TEXT,
  is_archived     INTEGER NOT NULL DEFAULT 0,
  archive_batch_id INTEGER,
  archived_at     TEXT,
  created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS archive_batches (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  scope                 TEXT NOT NULL DEFAULT 'both',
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

CREATE TABLE IF NOT EXISTS user_state (
  user_id    INTEGER PRIMARY KEY,
  state      TEXT NOT NULL,
  step       INTEGER NOT NULL DEFAULT 0,
  data       TEXT DEFAULT '{}',
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by);
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_blocked, is_banned);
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
CREATE INDEX IF NOT EXISTS idx_wallet_tx_user ON wallet_transactions(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_topup_status ON topup_requests(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_topup_archive ON topup_requests(is_archived, archive_batch_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_topup_user ON topup_requests(user_id, id DESC);

-- New default settings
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
