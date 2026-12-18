// Cloudflare D1 (SQLite) data layer

import { normalizeLang } from "./i18n.js";
import { buildDefaultSettings } from "./settings-schema.js";
import { iranDateKey, normalizeUsername, parseStrictInt } from "./utils.js";
import { isUnlimitedVpnServer, VPN_PRICE_DEFAULTS, volumePriceProfileForServer, volumeRetailPriceForServer, vpnUnlimitedPlanPrice } from "./vpn-pricing.js";

// ---------------- Automatic Idempotent Schema Migration ----------------

const migratedDbs = new WeakSet();
const migratingDbs = new WeakMap();

async function loadVpnPricingFromDb(db) {
  const values = { ...VPN_PRICE_DEFAULTS };
  if (db) {
    const { results = [] } = await db.prepare("SELECT key, value FROM settings WHERE key LIKE 'vpn_price_%'").all().catch(() => ({ results: [] }));
    for (const row of results) {
      const key = String(row.key || "").replace(/^vpn_price_/, "");
      const value = Number(row.value);
      if (Object.hasOwn(values, key) && Number.isSafeInteger(value) && value >= 0) values[key] = value;
    }
  }
  const unlimited = { 1: {}, 2: {}, 3: {} };
  for (let months = 1; months <= 3; months++) {
    for (let users = 1; users <= 3; users++) unlimited[months][users] = values[`unlimited_${months}_${users}`];
  }
  return {
    unlimited,
    volume: {
      economy: values.volume_economy,
      wireguard: values.volume_wireguard,
      fullTunnel: values.volume_fullTunnel,
      national: values.volume_national,
    },
  };
}

export async function loadVpnPricing(env) {
  return loadVpnPricingFromDb(env?.DB || null);
}

export async function saveVpnPrice(env, priceKey, value) {
  if (!env?.DB || !Object.hasOwn(VPN_PRICE_DEFAULTS, priceKey) || !Number.isSafeInteger(value) || value < 0) return false;
  await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).bind(`vpn_price_${priceKey}`, String(value)).run();

  if (priceKey.startsWith("volume_")) {
    const profile = priceKey.slice("volume_".length);
    const { results = [] } = await env.DB.prepare("SELECT id, name_fa, name_en, server_type FROM vpn_servers WHERE server_type = 'volume'").all();
    for (const server of results) {
      if (volumePriceProfileForServer(server) !== profile) continue;
      await env.DB.prepare("UPDATE vpn_servers SET price_per_gb = ?, price_per_day = 0 WHERE id = ?")
        .bind(value, server.id).run();
    }
  }
  return true;
}

async function retireLegacyUnlimitedServers(db) {
  // Delete unused economy-unlimited rows; retain only rows referenced by order history.
  await db.prepare(`DELETE FROM vpn_servers
    WHERE server_type = 'unlimited'
      AND NOT EXISTS (SELECT 1 FROM orders WHERE orders.vpn_server_id = vpn_servers.id)`).run();
  await db.prepare("UPDATE vpn_servers SET is_active = 0 WHERE server_type = 'unlimited'").run();
}

async function applyMrcPanelVolumePrices(db) {
  const seeded = await db.prepare("SELECT value FROM settings WHERE key = 'vpn_mrc_volume_prices_applied'").first();
  if (seeded) return;
  const { results = [] } = await db.prepare("SELECT id, name_fa, name_en, server_type FROM vpn_servers WHERE server_type = 'volume'").all();
  const pricing = await loadVpnPricingFromDb(db);
  for (const server of results) {
    const retailPrice = volumeRetailPriceForServer(server, pricing.volume);
    if (retailPrice === null) continue;
    await db.prepare("UPDATE vpn_servers SET price_per_gb = ?, price_per_day = 0 WHERE id = ?")
      .bind(retailPrice, server.id)
      .run();
  }
  await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('vpn_mrc_volume_prices_applied', '1')").run();
}

const REQUIRED_TABLES = [
  "users",
  "categories",
  "products",
  "vpn_servers",
  "vpn_test_links",
  "orders",
  "referrals",
  "wallet_transactions",
  "topup_requests",
  "archive_batches",
  "user_state",
  "settings",
  "testimonials",
];

export const MAX_ORDER_QTY = 9999;
export const MAX_CATEGORIES = 30;
export const VPN_MIN_GB = 1;
export const VPN_MAX_GB = 1000;
export const VPN_MIN_DAYS = 1;
export const VPN_MAX_DAYS = 30;

const USER_V2_COLUMNS = [
  ["lang_selected", "INTEGER NOT NULL DEFAULT 0"],
  ["visit_count", "INTEGER NOT NULL DEFAULT 1"],
  ["wallet_balance", "INTEGER NOT NULL DEFAULT 0"],
  ["referred_by", "INTEGER"],
  ["is_banned", "INTEGER NOT NULL DEFAULT 0"],
];

const PRODUCT_V2_COLUMNS = [
  ["category_id", "INTEGER"],
  ["min_qty", "INTEGER NOT NULL DEFAULT 1"],
  ["duration_enabled", "INTEGER NOT NULL DEFAULT 0"],
  ["duration_days", "INTEGER NOT NULL DEFAULT 30"],
  ["is_system", "INTEGER NOT NULL DEFAULT 0"],
];

const ORDER_V2_COLUMNS = [
  ["vpn_server_id", "INTEGER"],
  ["vpn_gb", "INTEGER NOT NULL DEFAULT 0"],
  ["vpn_months", "INTEGER NOT NULL DEFAULT 0"],
  ["vpn_users", "INTEGER NOT NULL DEFAULT 0"],
  ["duration_days", "INTEGER NOT NULL DEFAULT 0"],
  ["payment_method", "TEXT NOT NULL DEFAULT 'manual'"],
  ["nonce", "TEXT"],
  ["referral_rewarded", "INTEGER NOT NULL DEFAULT 0"],
  ["refunded", "INTEGER NOT NULL DEFAULT 0"],
  ["delivery_count", "INTEGER NOT NULL DEFAULT 0"],
  ["delivered_at", "TEXT"],
  ["receipt_file_id", "TEXT NOT NULL DEFAULT ''"],
  ["receipt_text", "TEXT NOT NULL DEFAULT ''"],
  ["is_archived", "INTEGER NOT NULL DEFAULT 0"],
  ["archive_batch_id", "INTEGER"],
  ["archived_at", "TEXT"],
  ["updated_at", "TEXT"],
];

const TOPUP_V2_COLUMNS = [
  ["is_archived", "INTEGER NOT NULL DEFAULT 0"],
  ["archive_batch_id", "INTEGER"],
  ["archived_at", "TEXT"],
];

const VPN_SERVER_V3_COLUMNS = [
  ["server_type", "TEXT NOT NULL DEFAULT 'volume'"],
  ["price_per_user_month", "INTEGER NOT NULL DEFAULT 0"],
];

const VPN_TEST_V2_COLUMNS = [
  ["server_id", "INTEGER"],
  ["claimed_server_id", "INTEGER"],
];

/**
 * Ensures all v2 tables, columns, indexes, and default settings exist in D1.
 * Runs at most once per Worker isolate cold start so unmigrated v1 databases
 * (or partially run Dashboard Console migrations) automatically self-heal without
 * breaking inline buttons or losing existing data.
 */
export async function ensureSchema(env) {
  const db = env?.DB;
  if (!db) return;
  if (migratedDbs.has(db)) return;
  if (migratingDbs.has(db)) return migratingDbs.get(db);

  const task = (async () => {
    await db.prepare(`CREATE TABLE IF NOT EXISTS testimonials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      photo_file_id TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`).run();

    const [tablesRes, userColsRes, prodColsRes, orderColsRes, topupColsRes, vpnTestColsRes, vpnServerColsRes] = await Promise.all([
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(),
      db.prepare("PRAGMA table_info(users)").all().catch(() => ({ results: [] })),
      db.prepare("PRAGMA table_info(products)").all().catch(() => ({ results: [] })),
      db.prepare("PRAGMA table_info(orders)").all().catch(() => ({ results: [] })),
      db.prepare("PRAGMA table_info(topup_requests)").all().catch(() => ({ results: [] })),
      db.prepare("PRAGMA table_info(vpn_test_links)").all().catch(() => ({ results: [] })),
      db.prepare("PRAGMA table_info(vpn_servers)").all().catch(() => ({ results: [] })),
    ]);

    const tables = new Set((tablesRes?.results || []).map((r) => r.name));
    const userCols = new Set((userColsRes?.results || []).map((r) => r.name));
    const prodCols = new Set((prodColsRes?.results || []).map((r) => r.name));
    const orderCols = new Set((orderColsRes?.results || []).map((r) => r.name));
    const topupCols = new Set((topupColsRes?.results || []).map((r) => r.name));
    const vpnTestCols = new Set((vpnTestColsRes?.results || []).map((r) => r.name));
    const vpnServerCols = new Set((vpnServerColsRes?.results || []).map((r) => r.name));

    if (tables.has("settings")) {
      await db.prepare("DELETE FROM settings WHERE key = 'vpn_economy_default_seeded' OR key LIKE 'vpn_price_economy_%' OR key LIKE 'vpn_price_tunnel_%'").run();
    }
    const ready =
      REQUIRED_TABLES.every((name) => tables.has(name)) &&
      USER_V2_COLUMNS.every(([col]) => userCols.has(col)) &&
      PRODUCT_V2_COLUMNS.every(([col]) => prodCols.has(col)) &&
      ORDER_V2_COLUMNS.every(([col]) => orderCols.has(col)) &&
      TOPUP_V2_COLUMNS.every(([col]) => topupCols.has(col)) &&
      VPN_TEST_V2_COLUMNS.every(([col]) => vpnTestCols.has(col)) &&
      VPN_SERVER_V3_COLUMNS.every(([col]) => vpnServerCols.has(col));

    if (ready) {
      await retireLegacyUnlimitedServers(db);
      await applyMrcPanelVolumePrices(db);
      migratedDbs.add(db);
      return;
    }

    const runSafe = async (sql) => {
      try {
        await db.prepare(sql).run();
        return true;
      } catch (e) {
        const msg = String(e?.message || e).toLowerCase();
        if (msg.includes("duplicate column") || msg.includes("already exists")) return false;
        throw e;
      }
    };

    if (!tables.has("users")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS users (
        id              INTEGER PRIMARY KEY,
        username        TEXT DEFAULT '',
        first_name      TEXT DEFAULT '',
        last_name       TEXT DEFAULT '',
        language_code   TEXT NOT NULL DEFAULT 'fa',
        lang_selected   INTEGER NOT NULL DEFAULT 0,
        visit_count     INTEGER NOT NULL DEFAULT 1,
        wallet_balance  INTEGER NOT NULL DEFAULT 0,
        referred_by     INTEGER,
        is_blocked      INTEGER NOT NULL DEFAULT 0,
        is_banned       INTEGER NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (referred_by) REFERENCES users(id)
      )`);
    }

    if (!tables.has("categories")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS categories (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name_fa    TEXT NOT NULL,
        name_en    TEXT NOT NULL,
        icon       TEXT DEFAULT '📂',
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active  INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
    }

    if (!tables.has("products")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS products (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        category_id      INTEGER,
        name_fa          TEXT NOT NULL,
        name_en          TEXT NOT NULL,
        description_fa   TEXT DEFAULT '',
        description_en   TEXT DEFAULT '',
        price            INTEGER NOT NULL DEFAULT 0,
        image_url        TEXT DEFAULT '',
        stock            INTEGER NOT NULL DEFAULT 9999,
        min_qty          INTEGER NOT NULL DEFAULT 1,
        duration_enabled INTEGER NOT NULL DEFAULT 0,
        duration_days    INTEGER NOT NULL DEFAULT 30,
        is_active        INTEGER NOT NULL DEFAULT 1,
        is_system        INTEGER NOT NULL DEFAULT 0,
        created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
    }

    const hadVpnTable = tables.has("vpn_servers");
    if (!hadVpnTable) {
      await runSafe(`CREATE TABLE IF NOT EXISTS vpn_servers (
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
      )`);
    }

    if (!tables.has("vpn_test_links")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS vpn_test_links (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id         INTEGER,
        link              TEXT NOT NULL,
        is_used           INTEGER NOT NULL DEFAULT 0,
        used_by           INTEGER,
        used_at           TEXT,
        used_date         TEXT,
        claimed_server_id INTEGER,
        created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
    }

    if (!tables.has("orders")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS orders (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id           INTEGER NOT NULL,
        product_id        INTEGER NOT NULL,
        vpn_server_id     INTEGER,
        vpn_gb            INTEGER NOT NULL DEFAULT 0,
        vpn_months        INTEGER NOT NULL DEFAULT 0,
        vpn_users         INTEGER NOT NULL DEFAULT 0,
        quantity          INTEGER NOT NULL DEFAULT 1,
        duration_days     INTEGER NOT NULL DEFAULT 0,
        total_price       INTEGER NOT NULL DEFAULT 0,
        payment_method    TEXT NOT NULL DEFAULT 'manual',
        status            TEXT NOT NULL DEFAULT 'pending',
        nonce             TEXT,
        referral_rewarded INTEGER NOT NULL DEFAULT 0,
        refunded          INTEGER NOT NULL DEFAULT 0,
        delivery_count    INTEGER NOT NULL DEFAULT 0,
        delivered_at      TEXT,
        is_archived       INTEGER NOT NULL DEFAULT 0,
        archive_batch_id  INTEGER,
        archived_at       TEXT,
        created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at        TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id),
        FOREIGN KEY (product_id) REFERENCES products(id)
      )`);
    }

    if (!tables.has("referrals")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS referrals (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        referrer_id      INTEGER NOT NULL,
        referred_id      INTEGER NOT NULL UNIQUE,
        signup_bonus     INTEGER NOT NULL DEFAULT 0,
        total_commission INTEGER NOT NULL DEFAULT 0,
        created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (referrer_id) REFERENCES users(id),
        FOREIGN KEY (referred_id) REFERENCES users(id)
      )`);
    }

    if (!tables.has("wallet_transactions")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS wallet_transactions (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id       INTEGER NOT NULL,
        type          TEXT NOT NULL,
        amount        INTEGER NOT NULL,
        balance_after INTEGER NOT NULL DEFAULT 0,
        ref_id        INTEGER,
        note          TEXT DEFAULT '',
        created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);
    }

    if (!tables.has("topup_requests")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS topup_requests (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id         INTEGER NOT NULL,
        amount          INTEGER NOT NULL,
        receipt_file_id TEXT DEFAULT '',
        receipt_text    TEXT DEFAULT '',
        status          TEXT NOT NULL DEFAULT 'pending',
        reviewed_by      INTEGER,
        reviewed_at      TEXT,
        is_archived      INTEGER NOT NULL DEFAULT 0,
        archive_batch_id INTEGER,
        archived_at      TEXT,
        created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);
    }

    if (!tables.has("archive_batches")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS archive_batches (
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
      )`);
    }

    if (!tables.has("user_state")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS user_state (
        user_id    INTEGER PRIMARY KEY,
        state      TEXT NOT NULL,
        step       INTEGER NOT NULL DEFAULT 0,
        data       TEXT DEFAULT '{}',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`);
    }

    if (!tables.has("settings")) {
      await runSafe(`CREATE TABLE IF NOT EXISTS settings (
        key   TEXT PRIMARY KEY,
        value TEXT
      )`);
    }

    if (tables.has("users")) {
      let addedLangSelected = false;
      for (const [col, def] of USER_V2_COLUMNS) {
        if (!userCols.has(col)) {
          const added = await runSafe(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
          if (col === "lang_selected" && added) addedLangSelected = true;
        }
      }
      if (addedLangSelected) {
        await runSafe("UPDATE users SET lang_selected = 1, visit_count = 2 WHERE visit_count = 1");
      }
    }

    if (tables.has("products")) {
      for (const [col, def] of PRODUCT_V2_COLUMNS) {
        if (!prodCols.has(col)) {
          await runSafe(`ALTER TABLE products ADD COLUMN ${col} ${def}`);
        }
      }
    }

    if (tables.has("orders")) {
      let addedUpdatedAt = false;
      for (const [col, def] of ORDER_V2_COLUMNS) {
        if (!orderCols.has(col)) {
          const added = await runSafe(`ALTER TABLE orders ADD COLUMN ${col} ${def}`);
          if (col === "updated_at" && added) addedUpdatedAt = true;
        }
      }
      if (addedUpdatedAt) {
        await runSafe("UPDATE orders SET updated_at = created_at WHERE updated_at IS NULL");
      }
    }

    if (tables.has("topup_requests")) {
      for (const [col, def] of TOPUP_V2_COLUMNS) {
        if (!topupCols.has(col)) {
          await runSafe(`ALTER TABLE topup_requests ADD COLUMN ${col} ${def}`);
        }
      }
    }

    if (tables.has("vpn_servers")) {
      for (const [col, def] of VPN_SERVER_V3_COLUMNS) {
        if (!vpnServerCols.has(col)) await runSafe(`ALTER TABLE vpn_servers ADD COLUMN ${col} ${def}`);
      }
    }

    if (tables.has("vpn_test_links")) {
      let upgradedVpnTest = false;
      for (const [col, def] of VPN_TEST_V2_COLUMNS) {
        if (!vpnTestCols.has(col)) {
          await runSafe(`ALTER TABLE vpn_test_links ADD COLUMN ${col} ${def}`);
          upgradedVpnTest = true;
        }
      }
      if (upgradedVpnTest) {
        await runSafe(
          "UPDATE vpn_test_links SET claimed_server_id = COALESCE(server_id, 0) WHERE is_used = 1 AND claimed_server_id IS NULL"
        );
        // Replace legacy 2-column unique index (used_by, used_date) so per-server daily claims work
        await runSafe("DROP INDEX IF EXISTS idx_vpn_test_daily");
      }
    }

    await retireLegacyUnlimitedServers(db);

    const indexes = [
      "CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by)",
      "CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)",
      "CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_blocked, is_banned)",
      "CREATE INDEX IF NOT EXISTS idx_products_active ON products(is_active)",
      "CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id, is_active)",
      "CREATE INDEX IF NOT EXISTS idx_categories_sort ON categories(is_active, sort_order, id)",
      "CREATE INDEX IF NOT EXISTS idx_vpn_servers_sort ON vpn_servers(is_active, sort_order, id)",
      "CREATE INDEX IF NOT EXISTS idx_vpn_test_pool_v2 ON vpn_test_links(is_used, server_id, id ASC)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_vpn_test_daily_srv ON vpn_test_links(used_by, used_date, claimed_server_id) WHERE used_by IS NOT NULL AND used_date IS NOT NULL AND claimed_server_id IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_orders_archive ON orders(is_archived, archive_batch_id, id DESC)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_nonce ON orders(nonce) WHERE nonce IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_wallet_tx_user ON wallet_transactions(user_id, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_topup_archive ON topup_requests(is_archived, archive_batch_id, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_topup_status ON topup_requests(status, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_topup_user ON topup_requests(user_id, id DESC)",
    ];
    for (const sql of indexes) {
      await runSafe(sql);
    }

    await runSafe(`INSERT OR IGNORE INTO settings (key, value) VALUES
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
      ('maintenance_en', '')`);

    // Seed two starter VPN servers ONCE when upgrading to VPN support (never re-seeds if admin deletes them)
    if (!hadVpnTable) {
      const seeded = await db.prepare("SELECT value FROM settings WHERE key = 'vpn_seeded'").first().catch(() => null);
      if (!seeded) {
        const cnt = await db.prepare("SELECT COUNT(*) AS c FROM vpn_servers").first().catch(() => ({ c: 0 }));
        if ((cnt?.c || 0) === 0) {
          await runSafe(
            `INSERT INTO vpn_servers (name_fa, name_en, flag, description_fa, description_en, price_per_gb, price_per_day, base_price, min_gb, max_gb, min_days, max_days, sort_order, is_active) VALUES
              ('سرور آلمان', 'Germany Server', '🇩🇪', 'سرعت بالا و پینگ پایدار — مناسب وب‌گردی و استریم', 'High speed & low latency', 3000, 0, 0, 1, 1000, 1, 30, 1, 1),
              ('سرور هلند', 'Netherlands Server', '🇳🇱', 'مناسب دانلود و استفاده روزمره بدون افت سرعت', 'Reliable European server', 3000, 0, 0, 1, 1000, 1, 30, 2, 1)`
          );
        }
        await runSafe("INSERT OR IGNORE INTO settings (key, value) VALUES ('vpn_seeded', '1')");
      }
    }

    await applyMrcPanelVolumePrices(db);

    migratedDbs.add(db);
  })();

  migratingDbs.set(db, task);
  try {
    await task;
  } finally {
    migratingDbs.delete(db);
  }
}

// ---------------- Settings ----------------

export async function loadSettings(env) {
  const defaults = buildDefaultSettings(env);
  if (!env.DB) return defaults;
  try {
    const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
    for (const row of results || []) {
      if (row.key in defaults && row.value !== null && row.value !== undefined) {
        defaults[row.key] = String(row.value);
      }
    }
  } catch (e) {
    console.error("loadSettings failed", e);
  }
  return defaults;
}

export async function setSetting(env, key, value) {
  if (!env.DB) return;
  try {
    await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
      .bind(key, String(value ?? ""))
      .run();
  } catch (e) {
    console.error("setSetting failed", key, e);
  }
}

// ---------------- Users ----------------

/**
 * Single-query atomic upsert (replaces 3 sequential queries in v1).
 * `row.visit_count === 1` reliably indicates a brand-new user created in this call.
 */
export async function upsertUser(env, from) {
  if (!env.DB || !from?.id) return null;
  const defaultLang = normalizeLang(from.language_code) || "fa";
  const username = normalizeUsername(from.username || "");
  const firstName = from.first_name || "";
  const lastName = from.last_name || "";
  try {
    const row = await env.DB.prepare(
      `INSERT INTO users (id, username, first_name, last_name, language_code, lang_selected, visit_count, is_blocked)
       VALUES (?, ?, ?, ?, ?, 0, 1, 0)
       ON CONFLICT(id) DO UPDATE SET
         username = excluded.username,
         first_name = excluded.first_name,
         last_name = excluded.last_name,
         is_blocked = 0,
         visit_count = users.visit_count + 1,
         updated_at = CURRENT_TIMESTAMP,
         last_seen_at = CURRENT_TIMESTAMP
       RETURNING *`
    )
      .bind(from.id, username, firstName, lastName, defaultLang)
      .first();
    if (row) return row;
    return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(from.id).first();
  } catch (e) {
    console.error("upsertUser failed", e);
    try {
      const existing = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(from.id).first();
      if (existing) {
        await env.DB.prepare(
          "UPDATE users SET username = ?, first_name = ?, last_name = ?, is_blocked = 0, updated_at = CURRENT_TIMESTAMP, last_seen_at = CURRENT_TIMESTAMP WHERE id = ?"
        )
          .bind(username, firstName, lastName, from.id)
          .run();
      } else {
        await env.DB.prepare(
          "INSERT INTO users (id, username, first_name, last_name, language_code) VALUES (?, ?, ?, ?, ?)"
        )
          .bind(from.id, username, firstName, lastName, defaultLang)
          .run();
      }
      return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(from.id).first();
    } catch (e2) {
      console.error("upsertUser fallback failed", e2);
      return null;
    }
  }
}

export async function getUser(env, userId) {
  if (!env.DB || !userId) return null;
  return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first();
}

export async function getUserLangById(env, userId, fallback = "fa") {
  if (!env.DB || !userId) return fallback;
  try {
    const row = await env.DB.prepare("SELECT language_code FROM users WHERE id = ?").bind(userId).first();
    if (row?.language_code === "en") return "en";
    if (row?.language_code === "fa") return "fa";
  } catch {}
  return fallback;
}

export function resolveLang(userRow, from) {
  if (userRow?.language_code === "en") return "en";
  if (userRow?.language_code === "fa") return "fa";
  return normalizeLang(from?.language_code) || "fa";
}

export async function setUserLang(env, userId, lang) {
  if (!env.DB) return;
  const safeLang = lang === "en" ? "en" : "fa";
  await env.DB.prepare(
    "UPDATE users SET language_code = ?, lang_selected = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  )
    .bind(safeLang, userId)
    .run();
}

export async function markUserBlocked(env, userId) {
  if (!env.DB) return;
  try {
    await env.DB.prepare(
      "UPDATE users SET is_blocked = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    )
      .bind(userId)
      .run();
  } catch {}
}

export async function deleteUserAndData(env, userId) {
  if (!env.DB || !userId) return { ok: false, reason: "no_db" };
  const user = await getUser(env, userId);
  if (!user) return { ok: false, reason: "not_found" };
  // Remove dependent/private records first (foreign keys are enabled in D1), while
  // keeping other users and their referral trees intact.
  const statements = [
    env.DB.prepare("UPDATE users SET referred_by = NULL WHERE referred_by = ?").bind(userId),
    env.DB.prepare("DELETE FROM orders WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM topup_requests WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM wallet_transactions WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM referrals WHERE referrer_id = ? OR referred_id = ?").bind(userId, userId),
    env.DB.prepare("UPDATE vpn_test_links SET used_by = NULL WHERE used_by = ?").bind(userId),
    env.DB.prepare("DELETE FROM user_state WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ];
  await env.DB.batch(statements);
  return { ok: true };
}

async function refreshArchiveBatchStats(env, batchId) {
  if (!env?.DB || !batchId) return;
  await env.DB.batch([
    env.DB.prepare(`UPDATE archive_batches SET
      orders_count = (SELECT COUNT(*) FROM orders WHERE archive_batch_id = ?),
      orders_paid_count = (SELECT COUNT(*) FROM orders WHERE archive_batch_id = ? AND status = 'paid'),
      orders_paid_sum = (SELECT COALESCE(SUM(total_price), 0) FROM orders WHERE archive_batch_id = ? AND status = 'paid'),
      topups_count = (SELECT COUNT(*) FROM topup_requests WHERE archive_batch_id = ?),
      topups_approved_count = (SELECT COUNT(*) FROM topup_requests WHERE archive_batch_id = ? AND status = 'approved'),
      topups_approved_sum = (SELECT COALESCE(SUM(amount), 0) FROM topup_requests WHERE archive_batch_id = ? AND status = 'approved'),
      receipt_photos_count = (SELECT COUNT(*) FROM topup_requests WHERE archive_batch_id = ? AND receipt_file_id IS NOT NULL AND receipt_file_id != '')
      WHERE id = ?`).bind(batchId, batchId, batchId, batchId, batchId, batchId, batchId, batchId),
    env.DB.prepare(`DELETE FROM archive_batches WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM orders WHERE archive_batch_id = ?)
      AND NOT EXISTS (SELECT 1 FROM topup_requests WHERE archive_batch_id = ?)`).bind(batchId, batchId, batchId),
  ]);
}

export async function deleteOrderPermanently(env, orderId) {
  if (!env?.DB || !orderId) return { ok: false, reason: "no_db" };
  const order = await env.DB.prepare("SELECT id, is_archived, archive_batch_id FROM orders WHERE id = ?").bind(orderId).first();
  if (!order) return { ok: false, reason: "not_found" };
  const result = await env.DB.prepare("DELETE FROM orders WHERE id = ?").bind(orderId).run();
  if (Number(result?.meta?.changes || 0) !== 1) return { ok: false, reason: "not_found" };
  if (Number(order.is_archived) === 1 && order.archive_batch_id) await refreshArchiveBatchStats(env, order.archive_batch_id);
  return { ok: true, isArchived: Number(order.is_archived) === 1, batchId: order.archive_batch_id || 0 };
}

export async function deleteTopupPermanently(env, topupId) {
  if (!env?.DB || !topupId) return { ok: false, reason: "no_db" };
  const req = await env.DB.prepare("SELECT id, is_archived, archive_batch_id FROM topup_requests WHERE id = ?").bind(topupId).first();
  if (!req) return { ok: false, reason: "not_found" };
  const result = await env.DB.prepare("DELETE FROM topup_requests WHERE id = ?").bind(topupId).run();
  if (Number(result?.meta?.changes || 0) !== 1) return { ok: false, reason: "not_found" };
  if (Number(req.is_archived) === 1 && req.archive_batch_id) await refreshArchiveBatchStats(env, req.archive_batch_id);
  return { ok: true, isArchived: Number(req.is_archived) === 1, batchId: req.archive_batch_id || 0 };
}

export async function deleteArchivedBatchPermanently(env, batchId) {
  if (!env?.DB || !batchId) return { ok: false, reason: "no_db" };
  const batch = await getArchiveBatch(env, batchId);
  if (!batch) return { ok: false, reason: "not_found" };
  const [orders, topups] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE is_archived = 1 AND archive_batch_id = ?").bind(batchId).first(),
    env.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE is_archived = 1 AND archive_batch_id = ?").bind(batchId).first(),
  ]);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM orders WHERE is_archived = 1 AND archive_batch_id = ?").bind(batchId),
    env.DB.prepare("DELETE FROM topup_requests WHERE is_archived = 1 AND archive_batch_id = ?").bind(batchId),
    env.DB.prepare("DELETE FROM archive_batches WHERE id = ?").bind(batchId),
  ]);
  return { ok: true, ordersDeleted: Number(orders?.c || 0), topupsDeleted: Number(topups?.c || 0) };
}

export async function deleteAllOrdersPermanently(env, expectedCount = null) {
  if (!env?.DB) return { ok: false, reason: "no_db" };
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM orders").first();
  const count = Number(row?.count || 0);
  if (!count) return { ok: false, reason: "empty", deleted: 0 };
  if (expectedCount !== null && count !== Number(expectedCount)) return { ok: false, reason: "changed", deleted: 0 };
  const deleteResult = expectedCount === null
    ? await env.DB.prepare("DELETE FROM orders").run()
    : await env.DB.prepare("DELETE FROM orders WHERE (SELECT COUNT(*) FROM orders) = ?").bind(count).run();
  const deleted = Number(deleteResult?.meta?.changes || 0);
  if (!deleted) return { ok: false, reason: "changed", deleted: 0 };
  await env.DB.batch([
    env.DB.prepare(`UPDATE archive_batches SET
      orders_count = 0, orders_paid_count = 0, orders_paid_sum = 0,
      receipt_photos_count = (SELECT COUNT(*) FROM topup_requests WHERE topup_requests.archive_batch_id = archive_batches.id AND topup_requests.receipt_file_id IS NOT NULL AND topup_requests.receipt_file_id != '')`),
    env.DB.prepare(`DELETE FROM archive_batches
      WHERE NOT EXISTS (SELECT 1 FROM topup_requests WHERE topup_requests.archive_batch_id = archive_batches.id AND topup_requests.is_archived = 1)`),
  ]);
  return { ok: true, deleted };
}

export async function deleteAllArchivedRecords(env) {
  if (!env?.DB) return { ok: false, reason: "no_db" };
  const [orders, topups] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE is_archived = 1").first(),
    env.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE is_archived = 1").first(),
  ]);
  const ordersDeleted = Number(orders?.c || 0);
  const topupsDeleted = Number(topups?.c || 0);
  if (ordersDeleted === 0 && topupsDeleted === 0) return { ok: false, reason: "empty" };
  await env.DB.batch([
    env.DB.prepare("DELETE FROM orders WHERE is_archived = 1"),
    env.DB.prepare("DELETE FROM topup_requests WHERE is_archived = 1"),
    env.DB.prepare("DELETE FROM archive_batches"),
  ]);
  return { ok: true, ordersDeleted, topupsDeleted };
}

export async function clearTopupReceipt(env, topupId) {
  if (!env.DB || !topupId) return false;
  const row = await env.DB.prepare(
    "SELECT receipt_file_id, receipt_text, archive_batch_id, is_archived FROM topup_requests WHERE id = ?"
  ).bind(topupId).first();
  if (!row || (!row.receipt_file_id && !row.receipt_text)) return false;
  const statements = [env.DB.prepare(
    "UPDATE topup_requests SET receipt_file_id = '', receipt_text = '' WHERE id = ?"
  ).bind(topupId)];
  if (row.receipt_file_id && Number(row.is_archived) === 1 && row.archive_batch_id) {
    statements.push(env.DB.prepare(
      "UPDATE archive_batches SET receipt_photos_count = MAX(0, receipt_photos_count - 1) WHERE id = ?"
    ).bind(row.archive_batch_id));
  }
  const results = await env.DB.batch(statements);
  return Boolean(results?.[0]?.meta?.changes);
}

export async function toggleUserBan(env, userId) {
  if (!env.DB) return null;
  return env.DB.prepare(
    `UPDATE users
     SET is_banned = CASE WHEN is_banned = 1 THEN 0 ELSE 1 END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?
     RETURNING *`
  )
    .bind(userId)
    .first();
}

export async function listUsers(env, { limit = 10, offset = 0 } = {}) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    "SELECT * FROM users ORDER BY id DESC LIMIT ? OFFSET ?"
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countUsers(env) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM users").first();
  return row?.c || 0;
}

export async function searchUsers(env, query, limit = 10) {
  if (!env.DB) return [];
  const raw = String(query ?? "").trim();
  const rawClean = raw.replace(/[%_]/g, "").trim();
  if (!rawClean) return [];

  const num = parseStrictInt(raw, { min: 1 });
  const uname = normalizeUsername(raw).replace(/[%_]/g, "");
  const like = `%${rawClean}%`;

  if (num !== null) {
    if (uname) {
      const { results } = await env.DB.prepare(
        "SELECT * FROM users WHERE id = ? OR username LIKE ? COLLATE NOCASE LIMIT ?"
      )
        .bind(num, `%${uname}%`, limit)
        .all();
      return results || [];
    }
    const { results } = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT ?")
      .bind(num, limit)
      .all();
    return results || [];
  }

  if (uname) {
    const { results } = await env.DB.prepare(
      `SELECT * FROM users
       WHERE username LIKE ? COLLATE NOCASE
          OR first_name LIKE ? COLLATE NOCASE
          OR last_name LIKE ? COLLATE NOCASE
       ORDER BY last_seen_at DESC LIMIT ?`
    )
      .bind(`%${uname}%`, like, like, limit)
      .all();
    return results || [];
  }

  // Non-ASCII query (e.g. Persian name): search first_name/last_name only (avoid username LIKE '%%')
  const { results } = await env.DB.prepare(
    `SELECT * FROM users
     WHERE first_name LIKE ? COLLATE NOCASE
        OR last_name LIKE ? COLLATE NOCASE
     ORDER BY last_seen_at DESC LIMIT ?`
  )
    .bind(like, like, limit)
    .all();
  return results || [];
}

export async function getUserProfileStats(env, userId) {
  if (!env.DB) {
    return { ordersCount: 0, totalSpent: 0, refCount: 0, refEarned: 0, referrer: null, pendingTopups: 0 };
  }
  const [ord, ref, top, u] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS c,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN total_price ELSE 0 END), 0) AS spent
       FROM orders WHERE user_id = ?`
    )
      .bind(userId)
      .first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS c,
              COALESCE(SUM(signup_bonus + total_commission), 0) AS earned
       FROM referrals WHERE referrer_id = ?`
    )
      .bind(userId)
      .first(),
    env.DB.prepare(
      "SELECT COUNT(*) AS c FROM topup_requests WHERE user_id = ? AND status = 'pending'"
    )
      .bind(userId)
      .first(),
    env.DB.prepare(
      `SELECT r.id, r.first_name, r.username
       FROM users u
       LEFT JOIN users r ON r.id = u.referred_by
       WHERE u.id = ?`
    )
      .bind(userId)
      .first(),
  ]);
  return {
    ordersCount: ord?.c || 0,
    totalSpent: ord?.spent || 0,
    refCount: ref?.c || 0,
    refEarned: ref?.earned || 0,
    pendingTopups: top?.c || 0,
    referrer: u?.id ? { id: u.id, first_name: u.first_name, username: u.username } : null,
  };
}

// ---------------- Broadcast cursors ----------------

export async function countBroadcastTargets(env, excludeId) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM users WHERE is_blocked = 0 AND is_banned = 0 AND id != ?"
  )
    .bind(excludeId)
    .first();
  return row?.c || 0;
}

export async function fetchBroadcastBatch(env, { afterId = 0, excludeId = 0, limit = 30 }) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    `SELECT id FROM users
     WHERE is_blocked = 0 AND is_banned = 0 AND id != ? AND id > ?
     ORDER BY id ASC LIMIT ?`
  )
    .bind(excludeId, afterId, limit)
    .all();
  return (results || []).map((r) => r.id);
}

// ---------------- Referrals ----------------

/**
 * Atomically attribute a brand-new user to `referrerId` and credit signup bonus if configured.
 * `referrals.referred_id` has a UNIQUE constraint so duplicate attribution is impossible.
 */
export async function registerReferral(env, settings, referrerId, newUserRow) {
  if (!env.DB || !newUserRow?.id || !referrerId) return null;
  if (settings.referral_enabled !== "1") return null;
  if (String(referrerId) === String(newUserRow.id)) return null;
  if (newUserRow.referred_by) return null;

  const referrer = await getUser(env, referrerId);
  if (!referrer || referrer.is_banned) return null;

  const bonus = parseStrictInt(settings.referral_bonus, { min: 0 }) ?? 0;

  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO referrals (referrer_id, referred_id, signup_bonus)
     VALUES (?, ?, ?)`
  )
    .bind(referrer.id, newUserRow.id, bonus)
    .run();

  if (!ins?.meta?.changes) return null;

  await env.DB.prepare(
    "UPDATE users SET referred_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND referred_by IS NULL"
  )
    .bind(referrer.id, newUserRow.id)
    .run();

  let newBalance = referrer.wallet_balance || 0;
  if (bonus > 0) {
    const updated = await env.DB.prepare(
      `UPDATE users SET wallet_balance = wallet_balance + ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? RETURNING wallet_balance`
    )
      .bind(bonus, referrer.id)
      .first();
    newBalance = updated?.wallet_balance ?? newBalance + bonus;

    await env.DB.prepare(
      `INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_id, note)
       VALUES (?, 'referral_bonus', ?, ?, ?, ?)`
    )
      .bind(referrer.id, bonus, newBalance, newUserRow.id, newUserRow.first_name || String(newUserRow.id))
      .run();
  }

  return {
    referrerId: referrer.id,
    referrerLang: referrer.language_code === "en" ? "en" : "fa",
    bonus,
    newBalance,
  };
}

/**
 * Idempotently credit referral commission for a PAID order.
 * Claims `orders.referral_rewarded = 1` atomically so commission is paid at most once.
 */
export async function awardReferralCommission(env, settings, orderId) {
  if (!env.DB || settings.referral_enabled !== "1") return null;
  const percent = parseStrictInt(settings.referral_commission_percent, { min: 0, max: 100 }) ?? 0;
  if (percent <= 0) return null;

  const claimed = await env.DB.prepare(
    `UPDATE orders
     SET referral_rewarded = 1, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'paid' AND referral_rewarded = 0
     RETURNING *`
  )
    .bind(orderId)
    .first();
  if (!claimed) return null;

  const buyer = await getUser(env, claimed.user_id);
  if (!buyer?.referred_by) return null;

  const commission = Math.floor((Number(claimed.total_price) * percent) / 100);
  if (commission <= 0) return null;

  const updated = await env.DB.prepare(
    `UPDATE users SET wallet_balance = wallet_balance + ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? RETURNING wallet_balance, language_code`
  )
    .bind(commission, buyer.referred_by)
    .first();
  if (!updated) return null;

  await env.DB.prepare(
    "UPDATE referrals SET total_commission = total_commission + ? WHERE referred_id = ?"
  )
    .bind(commission, buyer.id)
    .run();

  await env.DB.prepare(
    `INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_id, note)
     VALUES (?, 'referral_commission', ?, ?, ?, ?)`
  )
    .bind(buyer.referred_by, commission, updated.wallet_balance, claimed.id, `${percent}% #${claimed.id}`)
    .run();

  return {
    referrerId: buyer.referred_by,
    referrerLang: updated.language_code === "en" ? "en" : "fa",
    commission,
    percent,
    balanceAfter: updated.wallet_balance,
    orderId: claimed.id,
  };
}

export async function listReferrals(env, referrerId, { limit = 10, offset = 0 } = {}) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    `SELECT r.*, u.first_name, u.username
     FROM referrals r
     LEFT JOIN users u ON u.id = r.referred_id
     WHERE r.referrer_id = ?
     ORDER BY r.id DESC LIMIT ? OFFSET ?`
  )
    .bind(referrerId, limit, offset)
    .all();
  return results || [];
}

export async function countReferrals(env, referrerId) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id = ?")
    .bind(referrerId)
    .first();
  return row?.c || 0;
}

// ---------------- Wallet & Top-ups ----------------

export async function adjustWallet(env, userId, delta, { type, refId = null, note = "" }) {
  if (!env.DB || !Number.isSafeInteger(delta) || delta === 0) {
    return { ok: false, reason: "invalid_amount" };
  }
  let updated;
  if (delta > 0) {
    updated = await env.DB.prepare(
      `UPDATE users SET wallet_balance = wallet_balance + ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? RETURNING wallet_balance, language_code`
    )
      .bind(delta, userId)
      .first();
    if (!updated) return { ok: false, reason: "not_found" };
  } else {
    const abs = Math.abs(delta);
    updated = await env.DB.prepare(
      `UPDATE users SET wallet_balance = wallet_balance - ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND wallet_balance >= ? RETURNING wallet_balance, language_code`
    )
      .bind(abs, userId, abs)
      .first();
    if (!updated) return { ok: false, reason: "insufficient_balance" };
  }

  await env.DB.prepare(
    `INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_id, note)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(userId, type, delta, updated.wallet_balance, refId, String(note || "").slice(0, 300))
    .run();

  return {
    ok: true,
    balanceAfter: updated.wallet_balance,
    lang: updated.language_code === "en" ? "en" : "fa",
  };
}

export async function listWalletTransactions(env, userId, { limit = 10, offset = 0 } = {}) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    `SELECT * FROM wallet_transactions
     WHERE user_id = ?
     ORDER BY id DESC LIMIT ? OFFSET ?`
  )
    .bind(userId, limit, offset)
    .all();
  return results || [];
}

export async function countWalletTransactions(env, userId) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM wallet_transactions WHERE user_id = ?")
    .bind(userId)
    .first();
  return row?.c || 0;
}

export async function createTopupRequest(env, { userId, amount, receiptFileId = "", receiptText = "" }) {
  if (!env.DB) throw new Error("D1 database (DB) is not bound");
  const { meta } = await env.DB.prepare(
    `INSERT INTO topup_requests (user_id, amount, receipt_file_id, receipt_text, status)
     VALUES (?, ?, ?, ?, 'pending')`
  )
    .bind(userId, amount, receiptFileId, String(receiptText || "").slice(0, 1000))
    .run();
  return meta?.last_row_id;
}

export async function getTopupRequest(env, id) {
  if (!env.DB) return null;
  return env.DB.prepare(
    `SELECT t.*, u.first_name, u.username, u.language_code
     FROM topup_requests t
     LEFT JOIN users u ON u.id = t.user_id
     WHERE t.id = ?`
  )
    .bind(id)
    .first();
}

export async function listUserTopups(env, userId, { limit = 10, offset = 0 } = {}) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    "SELECT * FROM topup_requests WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?"
  )
    .bind(userId, limit, offset)
    .all();
  return results || [];
}

export async function countUserTopups(env, userId) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE user_id = ?")
    .bind(userId)
    .first();
  return row?.c || 0;
}

export async function listTopupRequests(env, { status = null, limit = 10, offset = 0 } = {}) {
  if (!env.DB) return [];
  if (status) {
    const { results } = await env.DB.prepare(
      `SELECT t.*, u.first_name, u.username
       FROM topup_requests t
       LEFT JOIN users u ON u.id = t.user_id
       WHERE t.status = ? AND COALESCE(t.is_archived, 0) = 0
       ORDER BY t.id DESC LIMIT ? OFFSET ?`
    )
      .bind(status, limit, offset)
      .all();
    return results || [];
  }
  const { results } = await env.DB.prepare(
    `SELECT t.*, u.first_name, u.username
     FROM topup_requests t
     LEFT JOIN users u ON u.id = t.user_id
     WHERE COALESCE(t.is_archived, 0) = 0
     ORDER BY t.id DESC LIMIT ? OFFSET ?`
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countTopupRequests(env, status = null) {
  if (!env.DB) return 0;
  if (status) {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM topup_requests WHERE status = ? AND COALESCE(is_archived, 0) = 0"
    )
      .bind(status)
      .first();
    return row?.c || 0;
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE COALESCE(is_archived, 0) = 0").first();
  return row?.c || 0;
}

/**
 * Atomically approve or reject a pending top-up request (prevents double-credit on concurrent admin clicks).
 */
export async function reviewTopupRequest(env, topupId, adminId, approve) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const nextStatus = approve ? "approved" : "rejected";
  const claimed = await env.DB.prepare(
    `UPDATE topup_requests
     SET status = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'pending' AND COALESCE(is_archived, 0) = 0
     RETURNING *`
  )
    .bind(nextStatus, adminId, topupId)
    .first();

  if (!claimed) return { ok: false, reason: "already_reviewed" };

  let balanceAfter = null;
  let userLang = await getUserLangById(env, claimed.user_id, "fa");
  if (approve) {
    const credit = await adjustWallet(env, claimed.user_id, claimed.amount, {
      type: "topup",
      refId: claimed.id,
      note: `#${claimed.id}`,
    });
    balanceAfter = credit.balanceAfter;
    userLang = credit.lang || userLang;
  }

  return { ok: true, request: claimed, balanceAfter, userLang };
}

// ---------------- Categories (Shop Sections) ----------------

const EDITABLE_CATEGORY_FIELDS = new Set(["name_fa", "name_en", "icon", "sort_order"]);

export async function listCategories(env, { activeOnly = false, limit = 50, offset = 0 } = {}) {
  if (!env.DB) return [];
  const where = activeOnly ? "WHERE c.is_active = 1" : "";
  const prodJoinCond = activeOnly
    ? "p.category_id = c.id AND p.is_active = 1"
    : "p.category_id = c.id";
  const { results } = await env.DB.prepare(
    `SELECT c.*, COUNT(p.id) AS product_count
     FROM categories c
     LEFT JOIN products p ON ${prodJoinCond}
     ${where}
     GROUP BY c.id
     ORDER BY c.sort_order ASC, c.id ASC
     LIMIT ? OFFSET ?`
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countCategories(env, { activeOnly = false } = {}) {
  if (!env.DB) return 0;
  const sql = activeOnly
    ? "SELECT COUNT(*) AS c FROM categories WHERE is_active = 1"
    : "SELECT COUNT(*) AS c FROM categories";
  const row = await env.DB.prepare(sql).first();
  return row?.c || 0;
}

export async function getCategory(env, id) {
  if (!env.DB || !id) return null;
  return env.DB.prepare(
    `SELECT c.*,
            (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count,
            (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.is_active = 1) AS active_product_count
     FROM categories c
     WHERE c.id = ?`
  )
    .bind(id)
    .first();
}

export async function createCategory(env, { name_fa, name_en = "", icon = "📂", sort_order = null }) {
  if (!env.DB) throw new Error("D1 database (DB) is not bound");
  let order = sort_order;
  if (order === null || order === undefined) {
    const row = await env.DB.prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM categories").first();
    order = (row?.m || 0) + 1;
  }
  const cleanFa = String(name_fa || "").trim() || `بخش ${order}`;
  const cleanEn = String(name_en || "").trim() || cleanFa;
  const cleanIcon = String(icon || "").trim() || "📂";
  const { meta } = await env.DB.prepare(
    `INSERT INTO categories (name_fa, name_en, icon, sort_order, is_active)
     VALUES (?, ?, ?, ?, 1)`
  )
    .bind(cleanFa, cleanEn, cleanIcon, order)
    .run();
  return meta?.last_row_id;
}

export async function updateCategoryField(env, categoryId, field, value) {
  if (!env.DB || !EDITABLE_CATEGORY_FIELDS.has(field)) return false;
  const { meta } = await env.DB.prepare(`UPDATE categories SET ${field} = ? WHERE id = ?`)
    .bind(value, categoryId)
    .run();
  return Boolean(meta?.changes);
}

export async function toggleCategoryActive(env, categoryId) {
  if (!env.DB) return null;
  return env.DB.prepare(
    `UPDATE categories
     SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END
     WHERE id = ?
     RETURNING *`
  )
    .bind(categoryId)
    .first();
}

export async function deleteCategorySafe(env, categoryId) {
  if (!env.DB || !categoryId) return { ok: false };
  await env.DB.prepare("UPDATE products SET category_id = NULL WHERE category_id = ?").bind(categoryId).run();
  const { meta } = await env.DB.prepare("DELETE FROM categories WHERE id = ?").bind(categoryId).run();
  return { ok: Boolean(meta?.changes) };
}

/**
 * Sets the exact number of ACTIVE shop sections (0..MAX_CATEGORIES):
 * - Re-activates existing inactive categories first so custom names are preserved.
 * - Creates default numbered sections if more are needed.
 * - Deactivates trailing active categories if reducing count (without deleting products/names).
 */
export async function setCategoryCount(env, targetCount) {
  if (!env.DB) return { ok: false, activeCount: 0, created: 0, activated: 0, deactivated: 0 };
  const target = Math.max(0, Math.min(MAX_CATEGORIES, Math.trunc(Number(targetCount) || 0)));

  const { results: allRows } = await env.DB.prepare(
    "SELECT id, is_active, sort_order FROM categories ORDER BY sort_order ASC, id ASC"
  ).all();
  const all = allRows || [];
  const active = all.filter((c) => Number(c.is_active) === 1);
  const inactive = all.filter((c) => Number(c.is_active) !== 1);

  let created = 0;
  let activated = 0;
  let deactivated = 0;

  if (target < active.length) {
    const toDisable = active.slice(target);
    for (const c of toDisable) {
      await env.DB.prepare("UPDATE categories SET is_active = 0 WHERE id = ?").bind(c.id).run();
      deactivated++;
    }
  } else if (target > active.length) {
    let need = target - active.length;
    for (const c of inactive) {
      if (need <= 0) break;
      await env.DB.prepare("UPDATE categories SET is_active = 1 WHERE id = ?").bind(c.id).run();
      activated++;
      need--;
    }
    let nextOrder = all.reduce((m, c) => Math.max(m, Number(c.sort_order) || 0), 0);
    let nextNum = active.length + activated;
    while (need > 0) {
      nextOrder++;
      nextNum++;
      await env.DB.prepare(
        "INSERT INTO categories (name_fa, name_en, icon, sort_order, is_active) VALUES (?, ?, '📂', ?, 1)"
      )
        .bind(`بخش ${nextNum}`, `Section ${nextNum}`, nextOrder)
        .run();
      created++;
      need--;
    }
  }

  const activeCount = await countCategories(env, { activeOnly: true });
  return { ok: true, activeCount, created, activated, deactivated };
}

// ---------------- Products ----------------

const EDITABLE_PRODUCT_FIELDS = new Set([
  "category_id",
  "name_fa",
  "name_en",
  "description_fa",
  "description_en",
  "price",
  "stock",
  "min_qty",
  "duration_enabled",
  "duration_days",
  "image_url",
]);

export async function listProducts(env, { activeOnly = true, categoryId = undefined, limit = 50, offset = 0 } = {}) {
  if (!env.DB) return [];
  const conds = ["COALESCE(p.is_system, 0) = 0"];
  const params = [];
  if (activeOnly) conds.push("p.is_active = 1");
  if (categoryId === 0) {
    conds.push(
      "(p.category_id IS NULL OR NOT EXISTS (SELECT 1 FROM categories c2 WHERE c2.id = p.category_id AND c2.is_active = 1))"
    );
  } else if (categoryId !== undefined && categoryId !== null) {
    conds.push("p.category_id = ?");
    params.push(categoryId);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const { results } = await env.DB.prepare(
    `SELECT p.*, c.name_fa AS cat_name_fa, c.name_en AS cat_name_en, c.icon AS cat_icon, c.is_active AS cat_is_active
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     ${where}
     ORDER BY p.id DESC LIMIT ? OFFSET ?`
  )
    .bind(...params, limit, offset)
    .all();
  return results || [];
}

export async function countProducts(env, { activeOnly = true, categoryId = undefined } = {}) {
  if (!env.DB) return 0;
  const conds = ["COALESCE(p.is_system, 0) = 0"];
  const params = [];
  if (activeOnly) conds.push("p.is_active = 1");
  if (categoryId === 0) {
    conds.push(
      "(p.category_id IS NULL OR NOT EXISTS (SELECT 1 FROM categories c2 WHERE c2.id = p.category_id AND c2.is_active = 1))"
    );
  } else if (categoryId !== undefined && categoryId !== null) {
    conds.push("p.category_id = ?");
    params.push(categoryId);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM products p ${where}`).bind(...params).first();
  return row?.c || 0;
}

export async function getProduct(env, id) {
  if (!env.DB || !id) return null;
  return env.DB.prepare(
    `SELECT p.*, c.name_fa AS cat_name_fa, c.name_en AS cat_name_en, c.icon AS cat_icon, c.is_active AS cat_is_active
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.id = ?`
  )
    .bind(id)
    .first();
}

export async function createProduct(env, data) {
  if (!env.DB) throw new Error("D1 database (DB) is not bound");
  const { meta } = await env.DB.prepare(
    `INSERT INTO products (name_fa, name_en, description_fa, description_en, price, image_url, stock, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
  )
    .bind(
      data.name_fa || "",
      data.name_en || data.name_fa || "",
      data.description_fa || "",
      data.description_en || "",
      data.price || 0,
      data.image_url || "",
      data.stock ?? 9999
    )
    .run();
  return meta?.last_row_id;
}

export async function updateProductField(env, productId, field, value) {
  if (!env.DB || !EDITABLE_PRODUCT_FIELDS.has(field)) return false;
  const { meta } = await env.DB.prepare(`UPDATE products SET ${field} = ? WHERE id = ?`)
    .bind(value, productId)
    .run();
  return Boolean(meta?.changes);
}

export async function toggleProductActive(env, productId) {
  if (!env.DB) return null;
  return env.DB.prepare(
    `UPDATE products
     SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END
     WHERE id = ?
     RETURNING *`
  )
    .bind(productId)
    .first();
}

export async function toggleProductDuration(env, productId) {
  if (!env.DB) return null;
  return env.DB.prepare(
    `UPDATE products
     SET duration_enabled = CASE WHEN COALESCE(duration_enabled, 0) = 1 THEN 0 ELSE 1 END
     WHERE id = ?
     RETURNING *`
  )
    .bind(productId)
    .first();
}

export async function setProductDurationDays(env, productId, days) {
  if (!env.DB) return null;
  const clamped = Math.max(1, Math.min(30, Math.trunc(Number(days) || 30)));
  return env.DB.prepare(
    `UPDATE products
     SET duration_days = ?, duration_enabled = 1
     WHERE id = ?
     RETURNING *`
  )
    .bind(clamped, productId)
    .first();
}

export async function deleteProductSafe(env, productId) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const ref = await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE product_id = ?")
    .bind(productId)
    .first();
  if ((ref?.c || 0) > 0) {
    return { ok: false, reason: "has_orders", count: ref.c };
  }
  const { meta } = await env.DB.prepare("DELETE FROM products WHERE id = ?").bind(productId).run();
  return meta?.changes ? { ok: true } : { ok: false, reason: "not_found" };
}

// ---------------- Orders ----------------

/**
 * Atomically place an order with:
 * - Nonce idempotency (prevents duplicate orders on rapid double-taps)
 * - Atomic stock verification & decrement (`stock >= quantity AND is_active = 1`)
 * - Atomic wallet deduction with compensating rollback on conflict
 */
export async function placeOrder(env, {
  userId, productId, quantity = 1, paymentMethod = "manual", nonce = null,
  expectedTotalPrice = null, receiptFileId = "", receiptText = "",
}) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ORDER_QTY) {
    return { ok: false, reason: "invalid_quantity" };
  }
  const method = paymentMethod === "wallet" ? "wallet" : "manual";

  if (nonce) {
    const dup = await env.DB.prepare("SELECT id FROM orders WHERE nonce = ?").bind(nonce).first();
    if (dup) return { ok: false, reason: "duplicate", orderId: dup.id };
  }

  const product = await getProduct(env, productId);
  if (!product || !product.is_active) return { ok: false, reason: "not_found" };
  const minQty = Math.max(1, Number(product.min_qty) || 1);
  if (quantity < minQty) return { ok: false, reason: "below_min_qty", minQty };
  if (product.stock < quantity) return { ok: false, reason: "out_of_stock" };
  const durationDays =
    Number(product.duration_enabled) === 1 ? Math.max(1, Math.min(30, Number(product.duration_days) || 30)) : 0;

  const totalPrice = Number(product.price) * quantity;
  if (!Number.isSafeInteger(totalPrice) || totalPrice < 0) {
    return { ok: false, reason: "invalid_total" };
  }
  if (expectedTotalPrice !== null && Number(expectedTotalPrice) !== totalPrice) {
    return { ok: false, reason: "price_changed", totalPrice };
  }

  if (method === "wallet") {
    const u = await getUser(env, userId);
    const bal = u?.wallet_balance || 0;
    if (bal < totalPrice) {
      return { ok: false, reason: "insufficient_balance", balance: bal, totalPrice, missing: totalPrice - bal };
    }
  }

  // 1) Atomically decrement stock
  const stockRes = await env.DB.prepare(
    "UPDATE products SET stock = stock - ? WHERE id = ? AND is_active = 1 AND stock >= ?"
  )
    .bind(quantity, product.id, quantity)
    .run();
  if (!stockRes?.meta?.changes) {
    return { ok: false, reason: "out_of_stock" };
  }

  // 2) Atomically deduct wallet if wallet payment
  let balanceAfter = null;
  let walletDeducted = false;
  if (method === "wallet" && totalPrice > 0) {
    const wRow = await env.DB.prepare(
      `UPDATE users SET wallet_balance = wallet_balance - ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND wallet_balance >= ? RETURNING wallet_balance`
    )
      .bind(totalPrice, userId, totalPrice)
      .first();
    if (!wRow) {
      // Compensate stock decrement
      await env.DB.prepare("UPDATE products SET stock = stock + ? WHERE id = ?")
        .bind(quantity, product.id)
        .run();
      const u = await getUser(env, userId);
      const bal = u?.wallet_balance || 0;
      return { ok: false, reason: "insufficient_balance", balance: bal, totalPrice, missing: Math.max(0, totalPrice - bal) };
    }
    balanceAfter = wRow.wallet_balance;
    walletDeducted = true;
  } else if (method === "wallet") {
    const u = await getUser(env, userId);
    balanceAfter = u?.wallet_balance || 0;
  }

  // 3) Insert order (protected by UNIQUE index on nonce)
  const status = method === "wallet" ? "paid" : "pending";
  let orderId;
  try {
    const ins = await env.DB.prepare(
      `INSERT INTO orders (user_id, product_id, quantity, duration_days, total_price, payment_method, status, nonce, receipt_file_id, receipt_text, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
    )
      .bind(userId, product.id, quantity, durationDays, totalPrice, method, status, nonce,
        String(receiptFileId || ""), String(receiptText || "").slice(0, 1000))
      .run();
    orderId = ins?.meta?.last_row_id;
  } catch (e) {
    // Compensate stock & wallet
    await env.DB.prepare("UPDATE products SET stock = stock + ? WHERE id = ?")
      .bind(quantity, product.id)
      .run();
    if (walletDeducted) {
      await env.DB.prepare(
        "UPDATE users SET wallet_balance = wallet_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      )
        .bind(totalPrice, userId)
        .run();
    }
    const msg = String(e?.message || e).toLowerCase();
    if (msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, reason: "duplicate" };
    }
    throw e;
  }

  // 4) Record wallet ledger entry
  if (walletDeducted) {
    await env.DB.prepare(
      `INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_id, note)
       VALUES (?, 'order_payment', ?, ?, ?, ?)`
    )
      .bind(userId, -totalPrice, balanceAfter, orderId, `#${orderId}`)
      .run();
  }

  return { ok: true, orderId, product, quantity, durationDays, totalPrice, paymentMethod: method, status, balanceAfter };
}

export async function getOrder(env, orderId) {
  if (!env.DB || !orderId) return null;
  return env.DB.prepare(
    `SELECT o.*,
            CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_fa, 'VPN') ELSE p.name_fa END AS name_fa,
            CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_en, vs.name_fa, 'VPN') ELSE p.name_en END AS name_en,
            u.first_name, u.username, u.language_code
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     LEFT JOIN vpn_servers vs ON vs.id = o.vpn_server_id
     LEFT JOIN users u ON u.id = o.user_id
     WHERE o.id = ?`
  )
    .bind(orderId)
    .first();
}

export async function attachOrderReceipt(env, { orderId, userId, fileId = "", receiptText = "" }) {
  if (!env.DB || !orderId || !userId || (!fileId && !receiptText)) return false;
  const result = await env.DB.prepare(
    `UPDATE orders SET receipt_file_id = ?, receipt_text = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND user_id = ? AND status = 'pending' AND payment_method = 'manual' AND is_archived = 0`
  ).bind(String(fileId || ""), String(receiptText || "").slice(0, 1000), orderId, userId).run();
  return Number(result?.meta?.changes || 0) === 1;
}

export async function listUserOrders(env, userId, { limit = 5, offset = 0 } = {}) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    `SELECT o.*,
            CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_fa, 'VPN') ELSE p.name_fa END AS name_fa,
            CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_en, vs.name_fa, 'VPN') ELSE p.name_en END AS name_en
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     LEFT JOIN vpn_servers vs ON vs.id = o.vpn_server_id
     WHERE o.user_id = ?
     ORDER BY o.id DESC LIMIT ? OFFSET ?`
  )
    .bind(userId, limit, offset)
    .all();
  return results || [];
}

export async function countUserOrders(env, userId) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE user_id = ?")
    .bind(userId)
    .first();
  return row?.c || 0;
}

export async function listOrders(env, { status = null, limit = 10, offset = 0 } = {}) {
  if (!env.DB) return [];
  const nameSelect = `
    CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_fa, 'VPN') ELSE p.name_fa END AS name_fa,
    CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_en, vs.name_fa, 'VPN') ELSE p.name_en END AS name_en`;
  if (status) {
    const { results } = await env.DB.prepare(
      `SELECT o.*, ${nameSelect}, u.first_name, u.username
       FROM orders o
       LEFT JOIN products p ON p.id = o.product_id
       LEFT JOIN vpn_servers vs ON vs.id = o.vpn_server_id
       LEFT JOIN users u ON u.id = o.user_id
       WHERE o.status = ? AND COALESCE(o.is_archived, 0) = 0
       ORDER BY o.id DESC LIMIT ? OFFSET ?`
    )
      .bind(status, limit, offset)
      .all();
    return results || [];
  }
  const { results } = await env.DB.prepare(
    `SELECT o.*, ${nameSelect}, u.first_name, u.username
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     LEFT JOIN vpn_servers vs ON vs.id = o.vpn_server_id
     LEFT JOIN users u ON u.id = o.user_id
     WHERE COALESCE(o.is_archived, 0) = 0
     ORDER BY o.id DESC LIMIT ? OFFSET ?`
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countOrders(env, status = null) {
  if (!env.DB) return 0;
  if (status) {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM orders WHERE status = ? AND COALESCE(is_archived, 0) = 0"
    )
      .bind(status)
      .first();
    return row?.c || 0;
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE COALESCE(is_archived, 0) = 0").first();
  return row?.c || 0;
}

export async function approveOrder(env, orderId) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const updated = await env.DB.prepare(
    `UPDATE orders
     SET status = 'paid', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'pending' AND COALESCE(is_archived, 0) = 0
     RETURNING *`
  )
    .bind(orderId)
    .first();
  if (!updated) return { ok: false, reason: "invalid_status" };
  const full = await getOrder(env, orderId);
  return { ok: true, order: full };
}

export async function recordOrderDelivery(env, orderId) {
  if (!env.DB || !orderId) return null;
  return env.DB.prepare(
    `UPDATE orders
     SET delivery_count = COALESCE(delivery_count, 0) + 1,
         delivered_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?
     RETURNING id, delivery_count, delivered_at`
  )
    .bind(orderId)
    .first();
}

export async function cancelOrder(env, orderId, { refundWallet = false } = {}) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const prev = await getOrder(env, orderId);
  if (!prev || prev.status === "cancelled" || Number(prev.is_archived) === 1) {
    return { ok: false, reason: "invalid_status" };
  }

  const changed = await env.DB.prepare(
    `UPDATE orders
     SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = ?
     RETURNING *`
  )
    .bind(orderId, prev.status)
    .first();
  if (!changed) return { ok: false, reason: "invalid_status" };

  // Restore product stock (skip for custom VPN orders)
  if (!prev.vpn_server_id) {
    await env.DB.prepare("UPDATE products SET stock = stock + ? WHERE id = ?")
      .bind(prev.quantity || 1, prev.product_id)
      .run();
  }

  let refunded = false;
  let balanceAfter = null;
  if (refundWallet && prev.status === "paid" && !prev.refunded && prev.total_price > 0) {
    const claimed = await env.DB.prepare(
      "UPDATE orders SET refunded = 1 WHERE id = ? AND refunded = 0"
    )
      .bind(orderId)
      .run();
    if (claimed?.meta?.changes) {
      const credit = await adjustWallet(env, prev.user_id, prev.total_price, {
        type: "order_refund",
        refId: orderId,
        note: `#${orderId}`,
      });
      refunded = credit.ok;
      balanceAfter = credit.balanceAfter;
    }
  }

  const full = await getOrder(env, orderId);
  return { ok: true, order: full, refunded, balanceAfter };
}

// ---------------- Stats ----------------

export async function getAdminCounters(env) {
  if (!env.DB) return { pendingOrders: 0, pendingTopups: 0 };
  const [o, t] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'pending' AND COALESCE(is_archived, 0) = 0").first(),
    env.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE status = 'pending' AND COALESCE(is_archived, 0) = 0").first(),
  ]);
  return { pendingOrders: o?.c || 0, pendingTopups: t?.c || 0 };
}

export async function getFullStats(env) {
  if (!env.DB) {
    return {
      users: 0, users7d: 0, blocked: 0, banned: 0, totalWallet: 0,
      productsActive: 0, productsTotal: 0,
      ordersTotal: 0, ordersPaid: 0, ordersPending: 0, ordersCancelled: 0,
      revenuePaid: 0, revenuePending: 0,
      pendingTopups: 0, pendingTopupsSum: 0,
      referralsCount: 0, referralsPaid: 0,
      archivedOrders: 0, archivedRevenue: 0, archivedTopups: 0, archivedPhotos: 0,
    };
  }
  const [u, p, o, top, ref, ao, at] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN created_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS last7d,
              SUM(CASE WHEN is_blocked = 1 THEN 1 ELSE 0 END) AS blocked,
              SUM(CASE WHEN is_banned = 1 THEN 1 ELSE 0 END) AS banned,
              COALESCE(SUM(wallet_balance), 0) AS total_wallet
       FROM users`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active
       FROM products WHERE COALESCE(is_system, 0) = 0`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN total_price ELSE 0 END), 0) AS rev_paid,
              COALESCE(SUM(CASE WHEN status = 'pending' THEN total_price ELSE 0 END), 0) AS rev_pending
       FROM orders WHERE COALESCE(is_archived, 0) = 0`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS s
       FROM topup_requests WHERE status = 'pending' AND COALESCE(is_archived, 0) = 0`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(signup_bonus + total_commission), 0) AS s
       FROM referrals`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN total_price ELSE 0 END), 0) AS rev_paid
       FROM orders WHERE COALESCE(is_archived, 0) = 1`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN receipt_file_id IS NOT NULL AND receipt_file_id != '' THEN 1 ELSE 0 END) AS photos
       FROM topup_requests WHERE COALESCE(is_archived, 0) = 1`
    ).first(),
  ]);

  return {
    users: u?.total || 0,
    users7d: u?.last7d || 0,
    blocked: u?.blocked || 0,
    banned: u?.banned || 0,
    totalWallet: u?.total_wallet || 0,
    productsActive: p?.active || 0,
    productsTotal: p?.total || 0,
    ordersTotal: o?.total || 0,
    ordersPaid: o?.paid || 0,
    ordersPending: o?.pending || 0,
    ordersCancelled: o?.cancelled || 0,
    revenuePaid: o?.rev_paid || 0,
    revenuePending: o?.rev_pending || 0,
    pendingTopups: top?.c || 0,
    pendingTopupsSum: top?.s || 0,
    referralsCount: ref?.c || 0,
    referralsPaid: ref?.s || 0,
    archivedOrders: ao?.total || 0,
    archivedRevenue: ao?.rev_paid || 0,
    archivedTopups: at?.total || 0,
    archivedPhotos: at?.photos || 0,
  };
}

// ---------------- Archive & Reset (Orders & Receipts) ----------------

export async function getArchiveSummary(env) {
  if (!env.DB) {
    return {
      activeOrders: 0, activeTopups: 0, activePhotos: 0,
      archivedOrders: 0, archivedPaidSum: 0,
      archivedTopups: 0, archivedApprovedSum: 0, archivedPhotos: 0,
      batchesCount: 0,
    };
  }
  const [ao, at, b] = await Promise.all([
    env.DB.prepare(
      `SELECT SUM(CASE WHEN COALESCE(is_archived, 0) = 0 THEN 1 ELSE 0 END) AS act,
              SUM(CASE WHEN COALESCE(is_archived, 0) = 1 THEN 1 ELSE 0 END) AS arc,
              COALESCE(SUM(CASE WHEN COALESCE(is_archived, 0) = 1 AND status = 'paid' THEN total_price ELSE 0 END), 0) AS arc_sum
       FROM orders`
    ).first(),
    env.DB.prepare(
      `SELECT SUM(CASE WHEN COALESCE(is_archived, 0) = 0 THEN 1 ELSE 0 END) AS act,
              SUM(CASE WHEN COALESCE(is_archived, 0) = 0 AND receipt_file_id IS NOT NULL AND receipt_file_id != '' THEN 1 ELSE 0 END) AS act_photos,
              SUM(CASE WHEN COALESCE(is_archived, 0) = 1 THEN 1 ELSE 0 END) AS arc,
              COALESCE(SUM(CASE WHEN COALESCE(is_archived, 0) = 1 AND status = 'approved' THEN amount ELSE 0 END), 0) AS arc_sum,
              SUM(CASE WHEN COALESCE(is_archived, 0) = 1 AND receipt_file_id IS NOT NULL AND receipt_file_id != '' THEN 1 ELSE 0 END) AS arc_photos
       FROM topup_requests`
    ).first(),
    env.DB.prepare("SELECT COUNT(*) AS c FROM archive_batches").first(),
  ]);
  return {
    activeOrders: ao?.act || 0,
    activeTopups: at?.act || 0,
    activePhotos: at?.act_photos || 0,
    archivedOrders: ao?.arc || 0,
    archivedPaidSum: ao?.arc_sum || 0,
    archivedTopups: at?.arc || 0,
    archivedApprovedSum: at?.arc_sum || 0,
    archivedPhotos: at?.arc_photos || 0,
    batchesCount: b?.c || 0,
  };
}

/**
 * Moves active orders and/or top-up receipts into a dated archive batch without deleting rows or receipt photos.
 * scope: 'both' | 'orders' | 'topups'
 */
export async function archiveRecords(env, { scope = "both", adminId = null } = {}) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const doOrders = scope === "both" || scope === "orders";
  const doTopups = scope === "both" || scope === "topups";
  const safeScope = doOrders && doTopups ? "both" : doOrders ? "orders" : "topups";

  const [oSnap, tSnap] = await Promise.all([
    doOrders
      ? env.DB.prepare(
          `SELECT COUNT(*) AS c,
                  SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid_c,
                  COALESCE(SUM(CASE WHEN status = 'paid' THEN total_price ELSE 0 END), 0) AS paid_sum
           FROM orders WHERE COALESCE(is_archived, 0) = 0`
        ).first()
      : Promise.resolve({ c: 0, paid_c: 0, paid_sum: 0 }),
    doTopups
      ? env.DB.prepare(
          `SELECT COUNT(*) AS c,
                  SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS app_c,
                  COALESCE(SUM(CASE WHEN status = 'approved' THEN amount ELSE 0 END), 0) AS app_sum,
                  SUM(CASE WHEN receipt_file_id IS NOT NULL AND receipt_file_id != '' THEN 1 ELSE 0 END) AS photos
           FROM topup_requests WHERE COALESCE(is_archived, 0) = 0`
        ).first()
      : Promise.resolve({ c: 0, app_c: 0, app_sum: 0, photos: 0 }),
  ]);

  const ordersCount = oSnap?.c || 0;
  const topupsCount = tSnap?.c || 0;
  if (ordersCount === 0 && topupsCount === 0) {
    return { ok: false, reason: "nothing_to_archive" };
  }

  const ins = await env.DB.prepare(
    `INSERT INTO archive_batches
       (scope, orders_count, orders_paid_count, orders_paid_sum, topups_count, topups_approved_count, topups_approved_sum, receipt_photos_count, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      safeScope,
      ordersCount,
      oSnap?.paid_c || 0,
      oSnap?.paid_sum || 0,
      topupsCount,
      tSnap?.app_c || 0,
      tSnap?.app_sum || 0,
      tSnap?.photos || 0,
      adminId ?? null
    )
    .run();
  const batchId = ins?.meta?.last_row_id;

  let actualOrders = 0;
  let actualTopups = 0;
  if (doOrders && ordersCount > 0) {
    const r = await env.DB.prepare(
      `UPDATE orders
       SET is_archived = 1, archive_batch_id = ?, archived_at = CURRENT_TIMESTAMP
       WHERE COALESCE(is_archived, 0) = 0`
    )
      .bind(batchId)
      .run();
    actualOrders = r?.meta?.changes || 0;
  }
  if (doTopups && topupsCount > 0) {
    const r = await env.DB.prepare(
      `UPDATE topup_requests
       SET is_archived = 1, archive_batch_id = ?, archived_at = CURRENT_TIMESTAMP
       WHERE COALESCE(is_archived, 0) = 0`
    )
      .bind(batchId)
      .run();
    actualTopups = r?.meta?.changes || 0;
  }

  if (actualOrders === 0 && actualTopups === 0) {
    await env.DB.prepare("DELETE FROM archive_batches WHERE id = ?").bind(batchId).run();
    return { ok: false, reason: "nothing_to_archive" };
  }

  // Re-sync exact totals from assigned rows (handles any concurrent insert cleanly)
  const [oExact, tExact] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS c,
              SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid_c,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN total_price ELSE 0 END), 0) AS paid_sum
       FROM orders WHERE archive_batch_id = ?`
    )
      .bind(batchId)
      .first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS c,
              SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS app_c,
              COALESCE(SUM(CASE WHEN status = 'approved' THEN amount ELSE 0 END), 0) AS app_sum,
              SUM(CASE WHEN receipt_file_id IS NOT NULL AND receipt_file_id != '' THEN 1 ELSE 0 END) AS photos
       FROM topup_requests WHERE archive_batch_id = ?`
    )
      .bind(batchId)
      .first(),
  ]);

  await env.DB.prepare(
    `UPDATE archive_batches
     SET orders_count = ?, orders_paid_count = ?, orders_paid_sum = ?,
         topups_count = ?, topups_approved_count = ?, topups_approved_sum = ?,
         receipt_photos_count = ?
     WHERE id = ?`
  )
    .bind(
      oExact?.c || 0,
      oExact?.paid_c || 0,
      oExact?.paid_sum || 0,
      tExact?.c || 0,
      tExact?.app_c || 0,
      tExact?.app_sum || 0,
      tExact?.photos || 0,
      batchId
    )
    .run();

  return {
    ok: true,
    batchId,
    ordersCount: oExact?.c || 0,
    topupsCount: tExact?.c || 0,
    photosCount: tExact?.photos || 0,
  };
}

export async function listArchiveBatches(env, { limit = 6, offset = 0 } = {}) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    "SELECT * FROM archive_batches ORDER BY id DESC LIMIT ? OFFSET ?"
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countArchiveBatches(env) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM archive_batches").first();
  return row?.c || 0;
}

export async function getArchiveBatch(env, batchId) {
  if (!env.DB || !batchId) return null;
  return env.DB.prepare("SELECT * FROM archive_batches WHERE id = ?").bind(batchId).first();
}

export async function restoreArchiveBatch(env, batchId) {
  if (!env.DB || !batchId) return { ok: false };
  const batch = await getArchiveBatch(env, batchId);
  if (!batch) return { ok: false, reason: "not_found" };
  const [oRes, tRes] = await Promise.all([
    env.DB.prepare(
      "UPDATE orders SET is_archived = 0, archive_batch_id = NULL, archived_at = NULL WHERE archive_batch_id = ?"
    )
      .bind(batchId)
      .run(),
    env.DB.prepare(
      "UPDATE topup_requests SET is_archived = 0, archive_batch_id = NULL, archived_at = NULL WHERE archive_batch_id = ?"
    )
      .bind(batchId)
      .run(),
  ]);
  await env.DB.prepare("DELETE FROM archive_batches WHERE id = ?").bind(batchId).run();
  return { ok: true, ordersRestored: oRes?.meta?.changes || 0, topupsRestored: tRes?.meta?.changes || 0 };
}

export async function listArchivedOrders(env, { batchId = 0, limit = 6, offset = 0 } = {}) {
  if (!env.DB) return [];
  const nameSelect = `
    CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_fa, 'VPN') ELSE p.name_fa END AS name_fa,
    CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_en, vs.name_fa, 'VPN') ELSE p.name_en END AS name_en`;
  if (batchId > 0) {
    const { results } = await env.DB.prepare(
      `SELECT o.*, ${nameSelect}, u.first_name, u.username
       FROM orders o
       LEFT JOIN products p ON p.id = o.product_id
       LEFT JOIN vpn_servers vs ON vs.id = o.vpn_server_id
       LEFT JOIN users u ON u.id = o.user_id
       WHERE COALESCE(o.is_archived, 0) = 1 AND o.archive_batch_id = ?
       ORDER BY o.id DESC LIMIT ? OFFSET ?`
    )
      .bind(batchId, limit, offset)
      .all();
    return results || [];
  }
  const { results } = await env.DB.prepare(
    `SELECT o.*, ${nameSelect}, u.first_name, u.username
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     LEFT JOIN vpn_servers vs ON vs.id = o.vpn_server_id
     LEFT JOIN users u ON u.id = o.user_id
     WHERE COALESCE(o.is_archived, 0) = 1
     ORDER BY o.id DESC LIMIT ? OFFSET ?`
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countArchivedOrders(env, { batchId = 0 } = {}) {
  if (!env.DB) return 0;
  if (batchId > 0) {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM orders WHERE COALESCE(is_archived, 0) = 1 AND archive_batch_id = ?"
    )
      .bind(batchId)
      .first();
    return row?.c || 0;
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE COALESCE(is_archived, 0) = 1").first();
  return row?.c || 0;
}

export async function listArchivedTopups(env, { batchId = 0, photosOnly = false, limit = 6, offset = 0 } = {}) {
  if (!env.DB) return [];
  const photoCond = photosOnly ? " AND t.receipt_file_id IS NOT NULL AND t.receipt_file_id != ''" : "";
  if (batchId > 0) {
    const { results } = await env.DB.prepare(
      `SELECT t.*, u.first_name, u.username
       FROM topup_requests t
       LEFT JOIN users u ON u.id = t.user_id
       WHERE COALESCE(t.is_archived, 0) = 1 AND t.archive_batch_id = ?${photoCond}
       ORDER BY t.id DESC LIMIT ? OFFSET ?`
    )
      .bind(batchId, limit, offset)
      .all();
    return results || [];
  }
  const { results } = await env.DB.prepare(
    `SELECT t.*, u.first_name, u.username
     FROM topup_requests t
     LEFT JOIN users u ON u.id = t.user_id
     WHERE COALESCE(t.is_archived, 0) = 1${photoCond}
     ORDER BY t.id DESC LIMIT ? OFFSET ?`
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countArchivedTopups(env, { batchId = 0, photosOnly = false } = {}) {
  if (!env.DB) return 0;
  const photoCond = photosOnly ? " AND receipt_file_id IS NOT NULL AND receipt_file_id != ''" : "";
  if (batchId > 0) {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM topup_requests WHERE COALESCE(is_archived, 0) = 1 AND archive_batch_id = ?${photoCond}`
    )
      .bind(batchId)
      .first();
    return row?.c || 0;
  }
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM topup_requests WHERE COALESCE(is_archived, 0) = 1${photoCond}`
  ).first();
  return row?.c || 0;
}

// ---------------- VPN Servers, Legacy Test-Link Storage & Orders ----------------

const EDITABLE_VPN_FIELDS = new Set([
  "name_fa",
  "name_en",
  "flag",
  "description_fa",
  "description_en",
  "price_per_gb",
  "price_per_day",
  "price_per_user_month",
  "base_price",
  "min_gb",
  "max_gb",
  "min_days",
  "max_days",
  "sort_order",
]);

export function calcVpnPrice(server, gb, days) {
  const base = Math.max(0, Number(server?.base_price) || 0);
  const perGb = Math.max(0, Number(server?.price_per_gb) || 0);
  const perDay = Math.max(0, Number(server?.price_per_day) || 0);
  const total = base + perGb * gb + perDay * days;
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

export async function listVpnServers(
  env,
  { activeOnly = false, userId = null, dateKey = iranDateKey(), limit = 50, offset = 0 } = {}
) {
  if (!env.DB) return [];
  const where = activeOnly
    ? "WHERE s.is_active = 1 AND s.server_type != 'unlimited'"
    : "WHERE s.server_type != 'unlimited'";
  const claimedExpr = userId
    ? `EXISTS (SELECT 1 FROM vpn_test_links l2 WHERE l2.used_by = ? AND l2.used_date = ? AND COALESCE(l2.claimed_server_id, 0) = s.id) AS claimed_today`
    : `0 AS claimed_today`;
  const params = userId ? [userId, dateKey, limit, offset] : [limit, offset];
  const { results } = await env.DB.prepare(
    `SELECT s.*,
            (SELECT COUNT(*) FROM vpn_test_links l WHERE l.server_id = s.id AND l.is_used = 0) AS dedicated_tests,
            (SELECT COUNT(*) FROM vpn_test_links l WHERE l.claimed_server_id = s.id AND l.is_used = 1) AS used_tests,
            ${claimedExpr}
     FROM vpn_servers s
     ${where}
     ORDER BY s.sort_order ASC, s.id ASC
     LIMIT ? OFFSET ?`
  )
    .bind(...params)
    .all();
  return results || [];
}

export async function countVpnServers(env, { activeOnly = false } = {}) {
  if (!env.DB) return 0;
  const where = activeOnly
    ? "WHERE is_active = 1 AND server_type != 'unlimited'"
    : "WHERE server_type != 'unlimited'";
  const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM vpn_servers ${where}`).first();
  return row?.c || 0;
}

export async function getVpnServer(env, id) {
  if (!env.DB || !id) return null;
  return env.DB.prepare(
    `SELECT s.*,
            (SELECT COUNT(*) FROM vpn_test_links l WHERE l.server_id = s.id AND l.is_used = 0) AS dedicated_tests,
            (SELECT COUNT(*) FROM vpn_test_links l WHERE l.claimed_server_id = s.id AND l.is_used = 1) AS used_tests
     FROM vpn_servers s
     WHERE s.id = ?`
  )
    .bind(id)
    .first();
}

export async function getVpnPoolStats(env, { serverId = null, dateKey = iranDateKey() } = {}) {
  if (!env.DB) {
    return {
      serversTotal: 0,
      serversActive: 0,
      availableTests: 0,
      sharedTests: 0,
      dedicatedTests: 0,
      usedTests: 0,
      usedToday: 0,
    };
  }
  const sv = await env.DB.prepare(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active FROM vpn_servers`
  ).first();

  if (serverId !== null && serverId > 0) {
    const lk = await env.DB.prepare(
      `SELECT SUM(CASE WHEN server_id = ? AND is_used = 0 THEN 1 ELSE 0 END) AS ded_avail,
              SUM(CASE WHEN server_id IS NULL AND is_used = 0 THEN 1 ELSE 0 END) AS shared_avail,
              SUM(CASE WHEN claimed_server_id = ? AND is_used = 1 THEN 1 ELSE 0 END) AS used,
              SUM(CASE WHEN claimed_server_id = ? AND is_used = 1 AND used_date = ? THEN 1 ELSE 0 END) AS today
       FROM vpn_test_links`
    )
      .bind(serverId, serverId, serverId, dateKey)
      .first();
    const ded = lk?.ded_avail || 0;
    const sh = lk?.shared_avail || 0;
    return {
      serversTotal: sv?.total || 0,
      serversActive: sv?.active || 0,
      availableTests: ded + sh,
      sharedTests: sh,
      dedicatedTests: ded,
      usedTests: lk?.used || 0,
      usedToday: lk?.today || 0,
    };
  }

  const lk = await env.DB.prepare(
    `SELECT SUM(CASE WHEN is_used = 0 THEN 1 ELSE 0 END) AS avail,
            SUM(CASE WHEN server_id IS NULL AND is_used = 0 THEN 1 ELSE 0 END) AS shared_avail,
            SUM(CASE WHEN server_id IS NOT NULL AND is_used = 0 THEN 1 ELSE 0 END) AS ded_avail,
            SUM(CASE WHEN is_used = 1 THEN 1 ELSE 0 END) AS used,
            SUM(CASE WHEN is_used = 1 AND used_date = ? THEN 1 ELSE 0 END) AS today
     FROM vpn_test_links`
  )
    .bind(dateKey)
    .first();
  return {
    serversTotal: sv?.total || 0,
    serversActive: sv?.active || 0,
    availableTests: lk?.avail || 0,
    sharedTests: lk?.shared_avail || 0,
    dedicatedTests: lk?.ded_avail || 0,
    usedTests: lk?.used || 0,
    usedToday: lk?.today || 0,
  };
}

export async function createVpnServer(env, data) {
  if (!env.DB) throw new Error("D1 database (DB) is not bound");
  const maxRow = await env.DB.prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM vpn_servers").first();
  const order = data.sort_order ?? (maxRow?.m || 0) + 1;
  const nameFa = String(data.name_fa || "").trim() || `سرور ${order}`;
  const nameEn = String(data.name_en || data.name_fa || "").trim() || `Server ${order}`;
  const serverType = data.server_type === "tunnel" ? "tunnel" : "volume";
  const pricing = await loadVpnPricingFromDb(env.DB);
  const retailPrice = volumeRetailPriceForServer({ server_type: serverType, name_fa: nameFa, name_en: nameEn }, pricing.volume);
  const { meta } = await env.DB.prepare(
    `INSERT INTO vpn_servers
       (name_fa, name_en, flag, description_fa, description_en, server_type, price_per_user_month, price_per_gb, price_per_day, base_price, min_gb, max_gb, min_days, max_days, sort_order, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
  )
    .bind(
      nameFa,
      nameEn,
      String(data.flag || "🌐").trim() || "🌐",
      String(data.description_fa || ""),
      String(data.description_en || ""),
      serverType,
      Math.max(0, Number(data.price_per_user_month) || 0),
      Math.max(0, Number(retailPrice ?? data.price_per_gb) || 0),
      Math.max(0, Number(retailPrice === null ? data.price_per_day : 0) || 0),
      Math.max(0, Number(data.base_price) || 0),
      Math.max(VPN_MIN_GB, Math.min(VPN_MAX_GB, Number(data.min_gb) || VPN_MIN_GB)),
      Math.max(VPN_MIN_GB, Math.min(VPN_MAX_GB, Number(data.max_gb) || VPN_MAX_GB)),
      Math.max(VPN_MIN_DAYS, Math.min(VPN_MAX_DAYS, Number(data.min_days) || VPN_MIN_DAYS)),
      Math.max(VPN_MIN_DAYS, Math.min(VPN_MAX_DAYS, Number(data.max_days) || VPN_MAX_DAYS)),
      order
    )
    .run();
  return meta?.last_row_id;
}

export async function updateVpnServerField(env, serverId, field, value) {
  if (!env.DB || !EDITABLE_VPN_FIELDS.has(field)) return false;
  const current = field === "name_fa" || field === "name_en" ? await getVpnServer(env, serverId) : null;
  const { meta } = await env.DB.prepare(`UPDATE vpn_servers SET ${field} = ? WHERE id = ?`)
    .bind(value, serverId)
    .run();
  if (meta?.changes && current?.server_type === "volume") {
    const pricing = await loadVpnPricingFromDb(env.DB);
    const retailPrice = volumeRetailPriceForServer({ ...current, [field]: value }, pricing.volume);
    if (retailPrice !== null) {
      await env.DB.prepare("UPDATE vpn_servers SET price_per_gb = ?, price_per_day = 0 WHERE id = ?")
        .bind(retailPrice, serverId)
        .run();
    }
  }
  return Boolean(meta?.changes);
}

export async function toggleVpnServerActive(env, serverId) {
  if (!env.DB || !serverId) return null;
  return env.DB.prepare(
    `UPDATE vpn_servers
     SET is_active = CASE WHEN COALESCE(is_active, 0) = 1 THEN 0 ELSE 1 END
     WHERE id = ?
     RETURNING *`
  )
    .bind(serverId)
    .first();
}

export async function deleteVpnServerSafe(env, serverId) {
  if (!env.DB || !serverId) return { ok: false, reason: "no_db" };
  // This is a hard delete even when historical orders reference the server. Their
  // financial/order rows remain intact; only the live server configuration is removed.
  await env.DB.prepare("UPDATE vpn_test_links SET server_id = NULL WHERE server_id = ? AND is_used = 0")
    .bind(serverId)
    .run();
  const { meta } = await env.DB.prepare("DELETE FROM vpn_servers WHERE id = ?").bind(serverId).run();
  return meta?.changes ? { ok: true } : { ok: false, reason: "not_found" };
}

/**
 * Bulk-inserts test subscription links (1 per line).
 * serverId = 0 / null -> shared pool usable by ALL servers from "Buy VPN" automatically.
 * serverId > 0        -> dedicated pool for that server (falls back to shared pool when empty).
 * Skips blank lines and exact unused duplicates already stored in memory.
 */
export async function addVpnTestLinks(env, rawText, { serverId = 0, maxBatch = 200 } = {}) {
  if (!env.DB) return { added: 0, skipped: 0, available: 0 };
  const targetSid = serverId > 0 ? Number(serverId) : null;
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && l.length <= 2000)
    .slice(0, maxBatch);

  if (!lines.length) {
    const avail = await countVpnTestLinks(env, { serverId: targetSid ?? 0, used: false });
    return { added: 0, skipped: 0, available: avail };
  }

  const { results: existingRows } = await env.DB.prepare(
    "SELECT link FROM vpn_test_links WHERE is_used = 0"
  ).all();
  const seen = new Set((existingRows || []).map((r) => r.link));

  let added = 0;
  let skipped = 0;
  for (const link of lines) {
    if (seen.has(link)) {
      skipped++;
      continue;
    }
    seen.add(link);
    await env.DB.prepare("INSERT INTO vpn_test_links (server_id, link, is_used) VALUES (?, ?, 0)")
      .bind(targetSid, link)
      .run();
    added++;
  }
  const available = await countVpnTestLinks(env, { serverId: targetSid ?? 0, used: false });
  return { added, skipped, available };
}

export async function listVpnTestLinks(env, { serverId = 0, used = false, limit = 8, offset = 0 } = {}) {
  if (!env.DB) return [];
  if (used) {
    if (serverId > 0) {
      const { results } = await env.DB.prepare(
        `SELECT l.*, u.first_name, u.username, vs.flag AS server_flag, vs.name_fa AS server_name_fa, vs.name_en AS server_name_en
         FROM vpn_test_links l
         LEFT JOIN users u ON u.id = l.used_by
         LEFT JOIN vpn_servers vs ON vs.id = l.claimed_server_id
         WHERE l.is_used = 1 AND l.claimed_server_id = ?
         ORDER BY l.used_at DESC, l.id DESC
         LIMIT ? OFFSET ?`
      )
        .bind(serverId, limit, offset)
        .all();
      return results || [];
    }
    const { results } = await env.DB.prepare(
      `SELECT l.*, u.first_name, u.username, vs.flag AS server_flag, vs.name_fa AS server_name_fa, vs.name_en AS server_name_en
       FROM vpn_test_links l
       LEFT JOIN users u ON u.id = l.used_by
       LEFT JOIN vpn_servers vs ON vs.id = l.claimed_server_id
       WHERE l.is_used = 1
       ORDER BY l.used_at DESC, l.id DESC
       LIMIT ? OFFSET ?`
    )
      .bind(limit, offset)
      .all();
    return results || [];
  }

  if (serverId > 0) {
    const { results } = await env.DB.prepare(
      `SELECT * FROM vpn_test_links
       WHERE is_used = 0 AND server_id = ?
       ORDER BY id ASC
       LIMIT ? OFFSET ?`
    )
      .bind(serverId, limit, offset)
      .all();
    return results || [];
  }

  const { results } = await env.DB.prepare(
    `SELECT * FROM vpn_test_links
     WHERE is_used = 0 AND server_id IS NULL
     ORDER BY id ASC
     LIMIT ? OFFSET ?`
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countVpnTestLinks(env, { serverId = null, used = false } = {}) {
  if (!env.DB) return 0;
  if (used) {
    if (serverId !== null && serverId > 0) {
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS c FROM vpn_test_links WHERE is_used = 1 AND claimed_server_id = ?"
      )
        .bind(serverId)
        .first();
      return row?.c || 0;
    }
    const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM vpn_test_links WHERE is_used = 1").first();
    return row?.c || 0;
  }
  if (serverId === 0) {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM vpn_test_links WHERE is_used = 0 AND server_id IS NULL"
    ).first();
    return row?.c || 0;
  }
  if (serverId !== null && serverId > 0) {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM vpn_test_links WHERE is_used = 0 AND server_id = ?"
    )
      .bind(serverId)
      .first();
    return row?.c || 0;
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM vpn_test_links WHERE is_used = 0").first();
  return row?.c || 0;
}

export async function deleteVpnTestLink(env, linkId) {
  if (!env.DB) return false;
  const { meta } = await env.DB.prepare("DELETE FROM vpn_test_links WHERE id = ? AND is_used = 0")
    .bind(linkId)
    .run();
  return Boolean(meta?.changes);
}

export async function clearUnusedVpnTestLinks(env, { serverId = 0 } = {}) {
  if (!env.DB) return 0;
  if (serverId > 0) {
    const { meta } = await env.DB.prepare("DELETE FROM vpn_test_links WHERE is_used = 0 AND server_id = ?")
      .bind(serverId)
      .run();
    return meta?.changes || 0;
  }
  const { meta } = await env.DB.prepare("DELETE FROM vpn_test_links WHERE is_used = 0 AND server_id IS NULL").run();
  return meta?.changes || 0;
}

/**
 * Atomically claims ONE unused test link from admin memory (`vpn_test_links`).
 * - ONLY pulls unused links uploaded by the admin (never invents/reuses links).
 * - When serverId > 0: prefers dedicated links for that server (`server_id = serverId`),
 *   and automatically falls back to the shared pool (`server_id IS NULL`) so every server
 *   added in "Buy VPN" works in "Get Test Server" with zero duplicate entry.
 * - Enforces 1 test per user per server per day (Iran date YYYY-MM-DD) via pre-check + UNIQUE index.
 */
export async function claimVpnTestLink(env, { serverId = 0, userId, dateKey = iranDateKey() }) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const targetSid = serverId > 0 ? Number(serverId) : 0;

  let server = null;
  if (targetSid > 0) {
    server = await getVpnServer(env, targetSid);
    if (!server || Number(server.is_active) !== 1) {
      return { ok: false, reason: "not_found" };
    }
  }

  const existing = await env.DB.prepare(
    "SELECT id FROM vpn_test_links WHERE used_by = ? AND used_date = ? AND COALESCE(claimed_server_id, 0) = ? LIMIT 1"
  )
    .bind(userId, dateKey, targetSid)
    .first();
  if (existing) {
    return { ok: false, reason: "already_claimed_today", server };
  }

  let claimed = null;
  try {
    if (targetSid > 0) {
      claimed = await env.DB.prepare(
        `UPDATE vpn_test_links
         SET is_used = 1, used_by = ?, used_at = CURRENT_TIMESTAMP, used_date = ?, claimed_server_id = ?
         WHERE id = (
           SELECT id FROM vpn_test_links
           WHERE is_used = 0 AND (server_id = ? OR server_id IS NULL)
           ORDER BY CASE WHEN server_id = ? THEN 0 ELSE 1 END ASC, id ASC
           LIMIT 1
         ) AND is_used = 0
         RETURNING *`
      )
        .bind(userId, dateKey, targetSid, targetSid, targetSid)
        .first();
    } else {
      claimed = await env.DB.prepare(
        `UPDATE vpn_test_links
         SET is_used = 1, used_by = ?, used_at = CURRENT_TIMESTAMP, used_date = ?, claimed_server_id = 0
         WHERE id = (
           SELECT id FROM vpn_test_links
           WHERE is_used = 0 AND server_id IS NULL
           ORDER BY id ASC
           LIMIT 1
         ) AND is_used = 0
         RETURNING *`
      )
        .bind(userId, dateKey)
        .first();
    }
  } catch (e) {
    const msg = String(e?.message || e).toLowerCase();
    if (msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, reason: "already_claimed_today", server };
    }
    throw e;
  }

  if (!claimed) {
    return { ok: false, reason: "empty_pool", server };
  }

  const [remDedicated, remShared, remTotal] = await Promise.all([
    targetSid > 0 ? countVpnTestLinks(env, { serverId: targetSid, used: false }) : Promise.resolve(0),
    countVpnTestLinks(env, { serverId: 0, used: false }),
    countVpnTestLinks(env, { serverId: null, used: false }),
  ]);
  return {
    ok: true,
    link: claimed.link,
    linkId: claimed.id,
    fromShared: claimed.server_id === null,
    remainingDedicated: remDedicated,
    remainingShared: remShared,
    remaining: remDedicated + remShared,
    remainingTotal: remTotal,
    server,
  };
}

async function getOrCreateVpnPlaceholderProductId(env) {
  const existing = await env.DB.prepare("SELECT id FROM products WHERE is_system = 1 ORDER BY id ASC LIMIT 1").first();
  if (existing?.id) return existing.id;
  const { meta } = await env.DB.prepare(
    `INSERT INTO products (name_fa, name_en, description_fa, description_en, price, image_url, stock, is_active, is_system)
     VALUES ('سرویس VPN', 'VPN Service', '', '', 0, '', 999999, 0, 1)`
  ).run();
  return meta?.last_row_id;
}

/**
 * Places a paid VPN order (1..1000 GB, 1..30 days) into `orders` so wallet checkout,
 * manual approval, manual file/link delivery, referral commission, refunds & archive all work seamlessly.
 */
export async function placeVpnOrder(env, {
  userId, serverId, gb = 0, days = 0, months = 0, users = 0,
  paymentMethod = "manual", nonce = null, expectedTotalPrice = null,
  receiptFileId = "", receiptText = "",
}) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const method = paymentMethod === "wallet" ? "wallet" : "manual";

  if (nonce) {
    const dup = await env.DB.prepare("SELECT id FROM orders WHERE nonce = ?").bind(nonce).first();
    if (dup) return { ok: false, reason: "duplicate", orderId: dup.id };
  }

  const server = await getVpnServer(env, serverId);
  if (!server || Number(server.is_active) !== 1) {
    return { ok: false, reason: "not_found" };
  }

  const minGb = Math.max(VPN_MIN_GB, Number(server.min_gb) || VPN_MIN_GB);
  const maxGb = Math.min(VPN_MAX_GB, Math.max(minGb, Number(server.max_gb) || VPN_MAX_GB));
  const minDays = Math.max(VPN_MIN_DAYS, Number(server.min_days) || VPN_MIN_DAYS);
  const maxDays = Math.min(VPN_MAX_DAYS, Math.max(minDays, Number(server.max_days) || VPN_MAX_DAYS));

  const unlimited = isUnlimitedVpnServer(server);
  let totalPrice;
  if (unlimited) {
    if (!Number.isInteger(months) || months < 1 || months > 3) return { ok: false, reason: "invalid_months" };
    if (!Number.isInteger(users) || users < 1 || users > 3) {
      return { ok: false, reason: "invalid_users" };
    }
    if (gb !== 0 || days !== 0) return { ok: false, reason: "invalid_plan" };
    totalPrice = vpnUnlimitedPlanPrice(server, months, users, await loadVpnPricingFromDb(env.DB));
  } else {
    if (!Number.isInteger(gb) || gb < minGb || gb > maxGb) {
      return { ok: false, reason: "invalid_gb", minGb, maxGb };
    }
    if (!Number.isInteger(days) || days < minDays || days > maxDays) {
      return { ok: false, reason: "invalid_days", minDays, maxDays };
    }
    totalPrice = calcVpnPrice(server, gb, days);
  }
  if (!Number.isSafeInteger(totalPrice) || totalPrice < 0) return { ok: false, reason: "invalid_total" };
  if (expectedTotalPrice !== null && Number(expectedTotalPrice) !== totalPrice) {
    return { ok: false, reason: "price_changed", totalPrice };
  }

  if (method === "wallet") {
    const u = await getUser(env, userId);
    const bal = u?.wallet_balance || 0;
    if (bal < totalPrice) {
      return { ok: false, reason: "insufficient_balance", balance: bal, totalPrice, missing: totalPrice - bal };
    }
  }

  const placeholderPid = await getOrCreateVpnPlaceholderProductId(env);

  let balanceAfter = null;
  let walletDeducted = false;
  if (method === "wallet" && totalPrice > 0) {
    const wRow = await env.DB.prepare(
      `UPDATE users SET wallet_balance = wallet_balance - ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND wallet_balance >= ? RETURNING wallet_balance`
    )
      .bind(totalPrice, userId, totalPrice)
      .first();
    if (!wRow) {
      const u = await getUser(env, userId);
      const bal = u?.wallet_balance || 0;
      return { ok: false, reason: "insufficient_balance", balance: bal, totalPrice, missing: Math.max(0, totalPrice - bal) };
    }
    balanceAfter = wRow.wallet_balance;
    walletDeducted = true;
  } else if (method === "wallet") {
    const u = await getUser(env, userId);
    balanceAfter = u?.wallet_balance || 0;
  }

  const status = method === "wallet" ? "paid" : "pending";
  let orderId;
  try {
    const ins = await env.DB.prepare(
      `INSERT INTO orders (user_id, product_id, vpn_server_id, vpn_gb, vpn_months, vpn_users, quantity, duration_days, total_price, payment_method, status, nonce, receipt_file_id, receipt_text, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
    )
      .bind(userId, placeholderPid, server.id, gb, unlimited ? months : 0, unlimited ? users : 0, days, totalPrice, method, status, nonce,
        String(receiptFileId || ""), String(receiptText || "").slice(0, 1000))
      .run();
    orderId = ins?.meta?.last_row_id;
  } catch (e) {
    if (walletDeducted) {
      await env.DB.prepare(
        "UPDATE users SET wallet_balance = wallet_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      )
        .bind(totalPrice, userId)
        .run();
    }
    const msg = String(e?.message || e).toLowerCase();
    if (msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, reason: "duplicate" };
    }
    throw e;
  }

  if (walletDeducted) {
    await env.DB.prepare(
      `INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_id, note)
       VALUES (?, 'order_payment', ?, ?, ?, ?)`
    )
      .bind(userId, -totalPrice, balanceAfter, orderId,
        unlimited ? `VPN #${orderId} (${months}mo / ${users} users)` : `VPN #${orderId} (${gb}GB / ${days}d)`)
      .run();
  }

  return { ok: true, orderId, server, gb, days, months: unlimited ? months : 0, users: unlimited ? users : 0,
    totalPrice, paymentMethod: method, status, balanceAfter };
}

// ---------------- Customer testimonials ----------------

export async function createTestimonial(env, { photoFileId, caption = "", createdBy = null }) {
  if (!env?.DB || !photoFileId) return null;
  const result = await env.DB.prepare(
    "INSERT INTO testimonials (photo_file_id, caption, created_by) VALUES (?, ?, ?)"
  ).bind(String(photoFileId), String(caption || "").slice(0, 900), createdBy).run();
  return Number(result?.meta?.last_row_id) || null;
}

export async function countTestimonials(env) {
  if (!env?.DB) return 0;
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM testimonials").first();
  return Number(row?.count || 0);
}

export async function listTestimonials(env, { limit = 10, offset = 0 } = {}) {
  if (!env?.DB) return [];
  const { results = [] } = await env.DB.prepare(
    "SELECT id, photo_file_id, caption, created_by, created_at FROM testimonials ORDER BY id DESC LIMIT ? OFFSET ?"
  ).bind(limit, offset).all();
  return results;
}

export async function getTestimonial(env, id) {
  if (!env?.DB || !id) return null;
  return env.DB.prepare("SELECT * FROM testimonials WHERE id = ?").bind(id).first();
}

export async function deleteTestimonial(env, id) {
  if (!env?.DB || !id) return false;
  const result = await env.DB.prepare("DELETE FROM testimonials WHERE id = ?").bind(id).run();
  return Number(result?.meta?.changes || 0) === 1;
}

// ---------------- Multi-step state ----------------

export async function setState(env, userId, state, step = 0, data = {}) {
  if (!env.DB) return;
  await env.DB.prepare(
    `INSERT INTO user_state (user_id, state, step, data, updated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id) DO UPDATE SET
       state = excluded.state,
       step = excluded.step,
       data = excluded.data,
       updated_at = CURRENT_TIMESTAMP`
  )
    .bind(userId, state, step, JSON.stringify(data || {}))
    .run();
}

export async function getState(env, userId) {
  if (!env.DB) return null;
  const row = await env.DB.prepare("SELECT * FROM user_state WHERE user_id = ?").bind(userId).first();
  if (!row) return null;
  try {
    row.data = JSON.parse(row.data || "{}");
  } catch {
    row.data = {};
  }
  return row;
}

export async function clearState(env, userId) {
  if (!env.DB) return false;
  const { meta } = await env.DB.prepare("DELETE FROM user_state WHERE user_id = ?").bind(userId).run();
  return Boolean(meta?.changes);
}
