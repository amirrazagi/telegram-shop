// Cloudflare D1 (SQLite) data layer

import { normalizeLang } from "./i18n.js";
import { buildDefaultSettings } from "./settings-schema.js";
import { normalizeUsername, parseStrictInt } from "./utils.js";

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
    return row || null;
  } catch (e) {
    console.error("upsertUser failed", e);
    return null;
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
       WHERE t.status = ?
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
     ORDER BY t.id DESC LIMIT ? OFFSET ?`
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countTopupRequests(env, status = null) {
  if (!env.DB) return 0;
  if (status) {
    const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE status = ?")
      .bind(status)
      .first();
    return row?.c || 0;
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests").first();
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
     WHERE id = ? AND status = 'pending'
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

// ---------------- Products ----------------

const EDITABLE_PRODUCT_FIELDS = new Set([
  "name_fa",
  "name_en",
  "description_fa",
  "description_en",
  "price",
  "stock",
  "image_url",
]);

export async function listProducts(env, { activeOnly = true, limit = 50, offset = 0 } = {}) {
  if (!env.DB) return [];
  const sql = activeOnly
    ? "SELECT * FROM products WHERE is_active = 1 ORDER BY id DESC LIMIT ? OFFSET ?"
    : "SELECT * FROM products ORDER BY id DESC LIMIT ? OFFSET ?";
  const { results } = await env.DB.prepare(sql).bind(limit, offset).all();
  return results || [];
}

export async function countProducts(env, { activeOnly = true } = {}) {
  if (!env.DB) return 0;
  const sql = activeOnly
    ? "SELECT COUNT(*) AS c FROM products WHERE is_active = 1"
    : "SELECT COUNT(*) AS c FROM products";
  const row = await env.DB.prepare(sql).first();
  return row?.c || 0;
}

export async function getProduct(env, id) {
  if (!env.DB || !id) return null;
  return env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(id).first();
}

export async function createProduct(env, data) {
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
export async function placeOrder(env, { userId, productId, quantity = 1, paymentMethod = "manual", nonce = null }) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    return { ok: false, reason: "invalid_quantity" };
  }
  const method = paymentMethod === "wallet" ? "wallet" : "manual";

  if (nonce) {
    const dup = await env.DB.prepare("SELECT id FROM orders WHERE nonce = ?").bind(nonce).first();
    if (dup) return { ok: false, reason: "duplicate", orderId: dup.id };
  }

  const product = await getProduct(env, productId);
  if (!product || !product.is_active) return { ok: false, reason: "not_found" };
  if (product.stock < quantity) return { ok: false, reason: "out_of_stock" };

  const totalPrice = Number(product.price) * quantity;
  if (!Number.isSafeInteger(totalPrice) || totalPrice < 0) {
    return { ok: false, reason: "invalid_total" };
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
      `INSERT INTO orders (user_id, product_id, quantity, total_price, payment_method, status, nonce, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
    )
      .bind(userId, product.id, quantity, totalPrice, method, status, nonce)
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

  return { ok: true, orderId, product, quantity, totalPrice, paymentMethod: method, status, balanceAfter };
}

export async function getOrder(env, orderId) {
  if (!env.DB || !orderId) return null;
  return env.DB.prepare(
    `SELECT o.*, p.name_fa, p.name_en, u.first_name, u.username, u.language_code
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     LEFT JOIN users u ON u.id = o.user_id
     WHERE o.id = ?`
  )
    .bind(orderId)
    .first();
}

export async function listUserOrders(env, userId, { limit = 5, offset = 0 } = {}) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    `SELECT o.*, p.name_fa, p.name_en
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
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
  if (status) {
    const { results } = await env.DB.prepare(
      `SELECT o.*, p.name_fa, p.name_en, u.first_name, u.username
       FROM orders o
       LEFT JOIN products p ON p.id = o.product_id
       LEFT JOIN users u ON u.id = o.user_id
       WHERE o.status = ?
       ORDER BY o.id DESC LIMIT ? OFFSET ?`
    )
      .bind(status, limit, offset)
      .all();
    return results || [];
  }
  const { results } = await env.DB.prepare(
    `SELECT o.*, p.name_fa, p.name_en, u.first_name, u.username
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     LEFT JOIN users u ON u.id = o.user_id
     ORDER BY o.id DESC LIMIT ? OFFSET ?`
  )
    .bind(limit, offset)
    .all();
  return results || [];
}

export async function countOrders(env, status = null) {
  if (!env.DB) return 0;
  if (status) {
    const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = ?")
      .bind(status)
      .first();
    return row?.c || 0;
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM orders").first();
  return row?.c || 0;
}

export async function approveOrder(env, orderId) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const updated = await env.DB.prepare(
    `UPDATE orders
     SET status = 'paid', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'pending'
     RETURNING *`
  )
    .bind(orderId)
    .first();
  if (!updated) return { ok: false, reason: "invalid_status" };
  const full = await getOrder(env, orderId);
  return { ok: true, order: full };
}

export async function cancelOrder(env, orderId, { refundWallet = false } = {}) {
  if (!env.DB) return { ok: false, reason: "no_db" };
  const prev = await getOrder(env, orderId);
  if (!prev || prev.status === "cancelled") {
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

  // Restore product stock
  await env.DB.prepare("UPDATE products SET stock = stock + ? WHERE id = ?")
    .bind(prev.quantity || 1, prev.product_id)
    .run();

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
    env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'pending'").first(),
    env.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE status = 'pending'").first(),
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
    };
  }
  const [u, p, o, top, ref] = await Promise.all([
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
       FROM products`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN total_price ELSE 0 END), 0) AS rev_paid,
              COALESCE(SUM(CASE WHEN status = 'pending' THEN total_price ELSE 0 END), 0) AS rev_pending
       FROM orders`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS s
       FROM topup_requests WHERE status = 'pending'`
    ).first(),
    env.DB.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(signup_bonus + total_commission), 0) AS s
       FROM referrals`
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
  };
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
