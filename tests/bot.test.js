import test from "node:test";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import worker, { handleCallback, handleMessage } from "../src/index.js";
import { texts } from "../src/i18n.js";
import { SETTINGS_DEF } from "../src/settings-schema.js";
import { BROADCAST_BATCH_SIZE } from "../src/admin.js";
import { claimVpnTestLink, countProducts, createVpnServer, getFullStats, listProducts, placeVpnOrder } from "../src/db.js";
import { iranDateKey, isValidImageRef, parseStrictInt, timingSafeEqual } from "../src/utils.js";
import { vpnUnlimitedPlanPrice } from "../src/vpn-pricing.js";
import { verifyTelegramWebAppData } from "../src/miniapp-api.js";
import { mainMenuKeyboard } from "../src/keyboards.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCHEMA_SQL = fs.readFileSync(path.join(ROOT, "schema.sql"), "utf8");
const MIGRATION_SQL = fs.readFileSync(path.join(ROOT, "migrations/001_upgrade_v2.sql"), "utf8");

/**
 * Minimal Cloudflare D1 adapter backed by real in-memory SQLite (`node:sqlite`).
 */
function createMockD1(initialSql = SCHEMA_SQL) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(initialSql);

  function makeStmt(sql, params = []) {
    return {
      bind(...args) {
        for (let i = 0; i < args.length; i++) {
          if (args[i] === undefined) {
            throw new TypeError(`D1_TYPE_ERROR: Type 'undefined' not supported at bind index ${i} in SQL: ${sql}`);
          }
        }
        return makeStmt(sql, args);
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...params);
        return row === undefined ? null : { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...params).map((r) => ({ ...r }));
        return { results: rows, success: true };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...params);
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

/**
 * Installs a mock Telegram Bot API fetch handler and captures all outgoing calls.
 */
function createHarness({ adminId = "100", blockedUsers = new Set(), failSendPhoto = false, initialSql = SCHEMA_SQL } = {}) {
  const DB = createMockD1(initialSql);
  const calls = [];
  let nextMsgId = 1000;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const method = String(url).split("/").pop();
    let body = {};
    if (opts?.body instanceof FormData) {
      for (const [key, value] of opts.body.entries()) {
        if (value instanceof Blob) {
          body[key] = { name: value.name || "", size: value.size, type: value.type };
        } else if (key === "reply_markup") {
          body[key] = JSON.parse(value);
        } else {
          body[key] = value;
        }
      }
    } else if (opts?.body) {
      body = JSON.parse(opts.body);
    }
    calls.push({ method, body });

    // Validate Telegram callback_data <= 64 UTF-8 bytes on EVERY outgoing keyboard!
    const kb = body?.reply_markup?.inline_keyboard;
    if (Array.isArray(kb)) {
      for (const row of kb) {
        for (const btn of row) {
          if (btn.callback_data !== undefined) {
            const byteLen = Buffer.byteLength(btn.callback_data, "utf8");
            assert.ok(byteLen <= 64, `callback_data exceeds 64 bytes (${byteLen}): ${btn.callback_data}`);
          }
        }
      }
    }

    if (method === "getMe") {
      return Response.json({ ok: true, result: { id: 999999, is_bot: true, username: "demo_shop_bot" } });
    }
    if (blockedUsers.has(Number(body.chat_id))) {
      return Response.json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, { status: 403 });
    }
    if (method === "sendPhoto" && failSendPhoto) {
      return Response.json({ ok: false, error_code: 400, description: "Bad Request: failed to get HTTP URL content" }, { status: 400 });
    }
    if (method === "sendPhoto" && body.caption && body.caption.length > 1024) {
      return Response.json({ ok: false, error_code: 400, description: "Bad Request: message caption is too long" }, { status: 400 });
    }
    if (method === "sendMessage" || method === "sendPhoto" || method === "copyMessage") {
      return Response.json({ ok: true, result: { message_id: ++nextMsgId, chat: { id: body.chat_id } } });
    }
    return Response.json({ ok: true, result: true });
  };

  const env = {
    DB,
    BOT_TOKEN: "123:TEST_TOKEN",
    WEBHOOK_SECRET: "super_secret_token_123",
    ADMIN_ID: adminId,
    SHOP_NAME_FA: "فروشگاه تست 🛍️",
    SHOP_NAME_EN: "Test Shop 🛍️",
  };

  return {
    DB,
    env,
    calls,
    clearCalls() {
      calls.length = 0;
    },
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function makeMsg(user, text, extra = {}) {
  return {
    message_id: 1,
    from: { is_bot: false, language_code: "fa", ...user },
    chat: { id: user.id, type: "private" },
    text,
    ...extra,
  };
}

function makeCb(user, data, msgExtra = {}) {
  return {
    id: `cb_${Math.random().toString(36).slice(2, 8)}`,
    from: { is_bot: false, language_code: "fa", ...user },
    data,
    message: {
      message_id: 55,
      chat: { id: user.id, type: "private" },
      text: "prev",
      ...msgExtra,
    },
  };
}

// ---------------- Static Integrity Tests ----------------

test("i18n dictionaries have matching keys between fa and en", () => {
  const faKeys = Object.keys(texts.fa).sort();
  const enKeys = Object.keys(texts.en).sort();
  assert.deepEqual(faKeys, enKeys);
});

test("Mini App launch is wired beside the composer and VPN is listed before the store", async () => {
  const h = createHarness();
  h.env.MINI_APP_URL = "https://shop.example.test/miniapp";
  try {
    const keyboard = mainMenuKeyboard(h.env, { vpn_enabled: "1", wallet_enabled: "1", referral_enabled: "1" }, "fa", 201).reply_markup.inline_keyboard;
    assert.equal(keyboard[0][0].callback_data, "menu:vpn");
    assert.equal(keyboard[1][0].web_app.url, h.env.MINI_APP_URL);

    await handleMessage(h.env, makeMsg({ id: 201, first_name: "Sara" }, "/start"));
    const menuButtonCall = h.calls.find((call) => call.method === "setChatMenuButton");
    assert.ok(menuButtonCall, "the /start flow should configure Telegram's composer menu button");
    assert.deepEqual(menuButtonCall.body, {
      chat_id: 201,
      menu_button: {
        type: "web_app",
        text: texts.fa.miniapp_open,
        web_app: { url: h.env.MINI_APP_URL },
      },
    });
  } finally {
    h.restore();
  }
});

test("Telegram Mini App authenticates initData and only registers card-transfer order after receipt", async () => {
  const h = createHarness();
  const botToken = h.env.BOT_TOKEN;
  const authDate = Math.floor(Date.now() / 1000);
  const telegramUser = { id: 6501, first_name: "Mini App Buyer", username: "mini_buyer", language_code: "fa" };
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: "AAEAAAE", user: JSON.stringify(telegramUser) });
  const dataCheck = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(dataCheck).digest("hex");
  params.set("hash", hash);
  const initData = params.toString();
  try {
    assert.equal((await verifyTelegramWebAppData(initData, botToken, authDate))?.id, telegramUser.id);
    assert.equal(await verifyTelegramWebAppData(initData.replace("mini_buyer", "attacker"), botToken, authDate), null);
    assert.equal(await verifyTelegramWebAppData(initData, botToken, authDate + 86401), null);

    const headers = { "x-telegram-init-data": initData, origin: "https://mini.example.test" };
    const bootstrap = await worker.fetch(new Request("https://mini.example.test/api/miniapp/bootstrap", { headers }), h.env);
    assert.equal(bootstrap.status, 200);
    assert.equal((await bootstrap.json()).user.id, telegramUser.id);
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE user_id = ?").bind(telegramUser.id).first().then((row) => row.c), 0);

    const missingReceipt = await worker.fetch(new Request("https://mini.example.test/api/miniapp/order", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ kind: "shop", productId: 1, quantity: 1, paymentMethod: "manual", requestId: "request_id_missing1" }),
    }), h.env);
    assert.equal(missingReceipt.status, 400);
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE user_id = ?").bind(telegramUser.id).first().then((row) => row.c), 0);

    const orderPayload = { kind: "shop", productId: 1, quantity: 1, expectedTotalPrice: 100000, paymentMethod: "manual", receiptText: "MINIAPP-TRACK-8801", requestId: "request_id_123456" };
    const orderResponse = await worker.fetch(new Request("https://mini.example.test/api/miniapp/order", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(orderPayload),
    }), h.env);
    assert.equal(orderResponse.status, 201);
    const created = await orderResponse.json();
    const order = await h.DB.prepare("SELECT status, receipt_text FROM orders WHERE id = ?").bind(created.orderId).first();
    assert.equal(order.status, "pending");
    assert.equal(order.receipt_text, "MINIAPP-TRACK-8801");
    const adminMessage = h.calls.find((call) => call.method === "sendMessage" && Number(call.body.chat_id) === 100);
    assert.ok(adminMessage);
    assert.ok(adminMessage.body.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === `adm:opay:${created.orderId}`));
    const duplicateResponse = await worker.fetch(new Request("https://mini.example.test/api/miniapp/order", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(orderPayload),
    }), h.env);
    assert.equal(duplicateResponse.status, 201);
    assert.equal((await duplicateResponse.json()).orderId, created.orderId);
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE user_id = ?").bind(telegramUser.id).first().then((row) => row.c), 1);

    const forbidden = await worker.fetch(new Request("https://mini.example.test/api/miniapp/bootstrap"), h.env);
    assert.equal(forbidden.status, 401);
  } finally {
    h.restore();
  }
});

test("SETTINGS_DEF codes and keys are all unique", () => {
  const codes = new Set(SETTINGS_DEF.map((d) => d.code));
  const keys = new Set(SETTINGS_DEF.map((d) => d.key));
  assert.equal(codes.size, SETTINGS_DEF.length);
  assert.equal(keys.size, SETTINGS_DEF.length);
});

test("utils: strict integer parsing & image validation & timingSafeEqual", () => {
  assert.equal(parseStrictInt("120,000"), 120000);
  assert.equal(parseStrictInt("۱۲۰٬۰۰۰"), 120000);
  assert.equal(parseStrictInt("٥٠٠٠"), 5000);
  assert.equal(parseStrictInt("120abc"), null);
  assert.equal(parseStrictInt("-50"), null);
  assert.equal(parseStrictInt(""), null);

  assert.equal(isValidImageRef("https://example.com/pic.jpg"), true);
  assert.equal(isValidImageRef("AgACAgQAAxkBAAIBZ2aBcDeFgHiJkLmNoPqRsTuVwXyZ"), true);
  assert.equal(isValidImageRef("http://example.com/pic.jpg"), false);
  assert.equal(isValidImageRef("javascript:alert(1)"), false);
  assert.equal(isValidImageRef("not a url"), false);

  assert.equal(timingSafeEqual("abc", "abc"), true);
  assert.equal(timingSafeEqual("abc", "abd"), false);
  assert.equal(timingSafeEqual("abc", "ab"), false);
});

// ---------------- Schema Idempotency & v1 Migration ----------------

test("schema.sql is idempotent (re-running never duplicates demo products)", async () => {
  const db = createMockD1();
  db.sqlite.exec(SCHEMA_SQL);
  db.sqlite.exec(SCHEMA_SQL);
  const row = await db.prepare("SELECT COUNT(*) AS c FROM products").first();
  assert.equal(row.c, 3);
});

test("migrations/001_upgrade_v2.sql cleanly upgrades a populated v1 database", async () => {
  const v1Sql = `
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, last_name TEXT,
      language_code TEXT DEFAULT 'fa', is_blocked INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE products (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name_fa TEXT NOT NULL, name_en TEXT NOT NULL,
      description_fa TEXT DEFAULT '', description_en TEXT DEFAULT '',
      price INTEGER NOT NULL DEFAULT 0, image_url TEXT DEFAULT '',
      stock INTEGER DEFAULT 9999, is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1, total_price INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE user_state (
      user_id INTEGER PRIMARY KEY, state TEXT NOT NULL, step INTEGER NOT NULL DEFAULT 0,
      data TEXT DEFAULT '{}', updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO users (id, username, first_name, language_code) VALUES (42, 'olduser', 'Ali', 'fa');
    INSERT INTO products (name_fa, name_en, price, stock) VALUES ('قدیمی', 'Old', 50000, 10);
    INSERT INTO orders (user_id, product_id, quantity, total_price, status) VALUES (42, 1, 1, 50000, 'paid');
  `;
  const db = createMockD1(v1Sql);
  db.sqlite.exec(MIGRATION_SQL);

  const u = await db.prepare("SELECT * FROM users WHERE id = 42").first();
  assert.equal(u.lang_selected, 1);
  assert.equal(u.visit_count, 2);
  assert.equal(u.wallet_balance, 0);
  assert.equal(u.is_banned, 0);

  const o = await db.prepare("SELECT * FROM orders WHERE id = 1").first();
  assert.equal(o.payment_method, "manual");
  assert.equal(o.referral_rewarded, 0);
  assert.equal(o.refunded, 0);
});

// ---------------- Security Tests ----------------

test("Worker security: fail-closed /webhook, POST-only header /set-webhook, minimal /", async () => {
  const h = createHarness();
  try {
    // Minimal home page & health
    const home = await worker.fetch(new Request("https://bot.example/"), h.env);
    assert.equal(await home.text(), "OK");

    const health = await worker.fetch(new Request("https://bot.example/health"), h.env);
    assert.deepEqual(await health.json(), { ok: true });

    // /webhook fails closed if WEBHOOK_SECRET is missing
    const envNoSecret = { ...h.env, WEBHOOK_SECRET: "" };
    const rMissing = await worker.fetch(
      new Request("https://bot.example/webhook", { method: "POST", body: "{}" }),
      envNoSecret
    );
    assert.equal(rMissing.status, 500);

    // /webhook rejects wrong secret
    const rBad = await worker.fetch(
      new Request("https://bot.example/webhook", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "wrong" },
        body: "{}",
      }),
      h.env
    );
    assert.equal(rBad.status, 401);

    // /set-webhook rejects GET (no secret in URL query string!)
    const rGet = await worker.fetch(new Request("https://bot.example/set-webhook?secret=super_secret_token_123"), h.env);
    assert.equal(rGet.status, 405);

    // /set-webhook succeeds with POST + x-setup-secret
    const rPost = await worker.fetch(
      new Request("https://bot.example/set-webhook", {
        method: "POST",
        headers: { "x-setup-secret": "super_secret_token_123" },
      }),
      h.env
    );
    assert.equal(rPost.status, 200);
    assert.ok(h.calls.some((c) => c.method === "setWebhook"));
  } finally {
    h.restore();
  }
});

// ---------------- Bug Fix Tests ----------------

test("Customer testimonials: admin can upload/delete review photos and users can browse the gallery", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleCallback(h.env, makeCb(admin, "adm:reviews"));
    await handleCallback(h.env, makeCb(admin, "adm:reviews:add"));
    await handleMessage(h.env, makeMsg(admin, undefined, {
      photo: [{ file_id: "testimonial-photo-id", width: 800, height: 600 }],
      caption: "رضایت عالی",
    }));

    const stored = await h.DB.prepare("SELECT photo_file_id, caption FROM testimonials").first();
    assert.deepEqual(stored, { photo_file_id: "testimonial-photo-id", caption: "رضایت عالی" });

    const user = { id: 702, first_name: "Customer" };
    await handleMessage(h.env, makeMsg(user, "/start fa"));
    h.clearCalls();
    await handleCallback(h.env, makeCb(user, "menu:reviews"));
    const galleryPhoto = h.calls.find((call) => call.method === "sendPhoto");
    assert.ok(galleryPhoto);
    assert.equal(galleryPhoto.body.photo, "testimonial-photo-id");
    assert.match(galleryPhoto.body.caption, /رضایت عالی/);

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:reviewdel:1"));
    await handleCallback(h.env, makeCb(admin, "adm:reviewdelc:1"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM testimonials").first().then((row) => row.count), 0);
  } finally {
    h.restore();
  }
});

test("Bug fix: language selection answers callback query ONLY ONCE and shows welcome_new", async () => {
  const h = createHarness();
  try {
    const user = { id: 201, first_name: "Sara" };
    await handleMessage(h.env, makeMsg(user, "/start"));
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0].body.text, /زبان/);

    h.clearCalls();
    await handleCallback(h.env, makeCb(user, "lang:en"));
    const answers = h.calls.filter((c) => c.method === "answerCallbackQuery");
    assert.equal(answers.length, 1, "answerCallbackQuery must be called exactly once");
    const welcomePhoto = h.calls.find((c) => c.method === "sendPhoto");
    assert.ok(welcomePhoto);
    assert.equal(welcomePhoto.body.photo.type, "image/jpeg");
    assert.ok(welcomePhoto.body.photo.size > 100_000);
    assert.match(welcomePhoto.body.caption, /Welcome to MRC VPN services!/); // welcome_new, NOT welcome_back!
  } finally {
    h.restore();
  }
});

test("Bug fix: photo product callbacks send new text message before deleting photo (no editMessageText crash)", async () => {
  const h = createHarness();
  try {
    await h.DB.prepare("UPDATE products SET image_url = 'https://cdn.example/p1.jpg' WHERE id = 1").run();
    const user = { id: 202, first_name: "Reza" };
    await handleMessage(h.env, makeMsg(user, "/start fa"));

    h.clearCalls();
    await handleCallback(h.env, makeCb(user, "prod:1"));
    assert.equal(h.calls[1].method, "sendPhoto");
    assert.equal(h.calls[2].method, "deleteMessage"); // deleted AFTER sendPhoto succeeded!

    // Now click "Buy" (`ord:1:1`) on that PHOTO message
    h.clearCalls();
    await handleCallback(h.env, makeCb(user, "ord:1:1", { text: undefined, photo: [{ file_id: "abc" }], caption: "cap" }));
    assert.ok(!h.calls.some((c) => c.method === "editMessageText"), "Must NOT call editMessageText on a photo message");
    const sendIdx = h.calls.findIndex((c) => c.method === "sendMessage");
    const delIdx = h.calls.findIndex((c) => c.method === "deleteMessage");
    assert.ok(sendIdx !== -1 && delIdx > sendIdx, "Must send new text message BEFORE deleting old photo");
  } finally {
    h.restore();
  }
});

test("Bug fix: broken product photo URL falls back to text view without deleting previous menu", async () => {
  const h = createHarness({ failSendPhoto: true });
  try {
    await h.DB.prepare("UPDATE products SET image_url = 'https://broken.example/404.jpg' WHERE id = 1").run();
    const user = { id: 203, first_name: "Mina" };
    await handleMessage(h.env, makeMsg(user, "/start en"));

    h.clearCalls();
    await handleCallback(h.env, makeCb(user, "prod:1"));
    assert.ok(h.calls.some((c) => c.method === "sendPhoto"));
    assert.ok(!h.calls.some((c) => c.method === "deleteMessage"), "Old message must NOT be deleted when sendPhoto fails");
    const fallback = h.calls.find((c) => c.method === "editMessageText");
    assert.ok(fallback);
    assert.match(fallback.body.text, /Sample Product 1/);
  } finally {
    h.restore();
  }
});

test("Bug fix: English order confirm & orders list have NO hardcoded Persian تومان or ؟", async () => {
  const h = createHarness();
  try {
    const user = { id: 204, first_name: "John", language_code: "en" };
    await handleMessage(h.env, makeMsg(user, "/start en"));
    h.clearCalls();
    await handleCallback(h.env, makeCb(user, "ord:1:2"));
    const edit = h.calls.find((c) => c.method === "editMessageText");
    assert.doesNotMatch(edit.body.text, /تومان|؟/);
    assert.match(edit.body.text, /200,000 Toman/);
  } finally {
    h.restore();
  }
});

test("Bug fix: /cancel reports nothing_to_cancel when no flow is active", async () => {
  const h = createHarness();
  try {
    const user = { id: 205, first_name: "Nima" };
    await handleMessage(h.env, makeMsg(user, "/start fa"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(user, "/cancel"));
    assert.match(h.calls[0].body.text, /عملیات جاری‌ای برای لغو وجود ندارد/);
  } finally {
    h.restore();
  }
});

// ---------------- Profile & Referral Tests ----------------

test("Profile & Referrals: invite link generation, signup bonus, self/repeat guards & purchase commission", async () => {
  const h = createHarness();
  try {
    const alice = { id: 301, first_name: "Alice", username: "alice_dev", language_code: "en" };
    const bob = { id: 302, first_name: "Bob", username: "bob_buyer", language_code: "fa" };

    // Alice joins & visits referral page -> getMe auto-caches bot username
    await handleMessage(h.env, makeMsg(alice, "/start en"));
    h.clearCalls();
    await handleCallback(h.env, makeCb(alice, "menu:ref"));
    const refMsg = h.calls.find((c) => c.method === "editMessageText");
    assert.match(refMsg.body.text, /https:\/\/t\.me\/demo_shop_bot\?start=ref_301/);

    // Self-referral must be ignored
    await handleMessage(h.env, makeMsg(alice, "/start ref_301"));
    const aliceSelf = await h.DB.prepare("SELECT referred_by, wallet_balance FROM users WHERE id = 301").first();
    assert.equal(aliceSelf.referred_by, null);
    assert.equal(aliceSelf.wallet_balance, 0);

    // Bob joins using Alice's invite link (BEFORE choosing language!)
    h.clearCalls();
    await handleMessage(h.env, makeMsg(bob, "/start ref_301"));
    const bobRow = await h.DB.prepare("SELECT referred_by FROM users WHERE id = 302").first();
    assert.equal(bobRow.referred_by, 301);

    // Default signup bonus is 5,000 -> Alice gets +5,000 & notification in English!
    const aliceAfter = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 301").first();
    assert.equal(aliceAfter.wallet_balance, 5000);
    const notifyAlice = h.calls.find((c) => c.method === "sendMessage" && c.body.chat_id === 301);
    assert.ok(notifyAlice);
    assert.match(notifyAlice.body.text, /New Referral/);
    assert.match(notifyAlice.body.text, /\+5,000 Toman/);

    // Existing user Bob clicking another link must NOT double-credit or change referrer
    await handleMessage(h.env, makeMsg(bob, "/start ref_301"));
    const aliceStill = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 301").first();
    assert.equal(aliceStill.wallet_balance, 5000);

    // Bob buys Sample Product 1 (100,000) via manual order -> admin approves -> Alice gets 5% = 5,000 commission!
    await handleCallback(h.env, makeCb(bob, "lang:fa"));
    await handleCallback(h.env, makeCb(bob, "cfm:1:1:m:nonce001"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders").first().then((row) => row.c), 0);
    await handleMessage(h.env, makeMsg(bob, "TRACK-REFERRAL-1"));
    const admin = { id: 100, first_name: "Admin" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleCallback(h.env, makeCb(admin, "adm:opay:1"));

    // Repeat approve must NOT double-pay commission!
    await handleCallback(h.env, makeCb(admin, "adm:opay:1"));

    const aliceFinal = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 301").first();
    assert.equal(aliceFinal.wallet_balance, 10000); // 5,000 signup + 5,000 commission

    // Profile displays referral count & earnings
    h.clearCalls();
    await handleCallback(h.env, makeCb(alice, "menu:profile"));
    const prof = h.calls.find((c) => c.method === "editMessageText");
    assert.match(prof.body.text, /10,000 Toman/);
    assert.match(prof.body.text, /Referrals: <b>1<\/b>/);
  } finally {
    h.restore();
  }
});

// ---------------- Wallet Top-up, Purchase, Idempotency & Refund ----------------

test("Wallet: top-up with receipt photo, double-approve guard, instant purchase, stock decrement, nonce guard & cancel refund", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Boss" };
    const buyer = { id: 401, first_name: "Kian" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(buyer, "/start fa"));

    // Buyer starts custom top-up with Persian digits
    await handleCallback(h.env, makeCb(buyer, "wal:custom"));
    await handleMessage(h.env, makeMsg(buyer, "۵۰۰٬۰۰۰"));
    // Sends photo receipt (with no `text` field!)
    h.clearCalls();
    await handleMessage(
      h.env,
      makeMsg(buyer, undefined, {
        text: undefined,
        caption: "کد پیگیری 987654",
        photo: [{ file_id: "small_id" }, { file_id: "AgACAgQAAxkBAAIBReceiptPhotoId123456" }],
      })
    );
    assert.ok(h.calls.some((c) => c.method === "sendPhoto" && String(c.body.chat_id) === "100"));

    // Admin approves twice (second MUST be rejected as already reviewed!)
    await handleCallback(h.env, makeCb(admin, "adm:tapp:1"));
    await handleCallback(h.env, makeCb(admin, "adm:tapp:1"));
    let u = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 401").first();
    assert.equal(u.wallet_balance, 500000);

    // Buyer pays for 2x Product 1 (2 * 100,000 = 200,000) via wallet with nonce `deadbeef`
    await handleCallback(h.env, makeCb(buyer, "cfm:1:2:w:deadbeef"));
    // Double-tap with same nonce MUST be ignored!
    await handleCallback(h.env, makeCb(buyer, "cfm:1:2:w:deadbeef"));

    u = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 401").first();
    const p1 = await h.DB.prepare("SELECT stock FROM products WHERE id = 1").first();
    const orderCount = await h.DB.prepare("SELECT COUNT(*) AS c FROM orders").first();
    assert.equal(u.wallet_balance, 300000);
    assert.equal(p1.stock, 98); // started at 100
    assert.equal(orderCount.c, 1);

    // Admin cancels paid order WITH refund -> restores stock AND refunds 200,000!
    await handleCallback(h.env, makeCb(admin, "adm:ocanr:1"));
    // Double cancel must NOT double refund!
    await handleCallback(h.env, makeCb(admin, "adm:ocanr:1"));

    u = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 401").first();
    const p1After = await h.DB.prepare("SELECT stock FROM products WHERE id = 1").first();
    assert.equal(u.wallet_balance, 500000);
    assert.equal(p1After.stock, 100);

    // Real stats revenue must be 0 because the only order was cancelled
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:stats"));
    const statsMsg = h.calls.find((c) => c.method === "editMessageText");
    assert.match(statsMsg.body.text, /درآمد واقعی \(پرداخت‌شده\): <b>0 تومان<\/b>/);
  } finally {
    h.restore();
  }
});

// ---------------- Admin Full Customization & Product Editing ----------------

test("Admin Panel: edit settings dynamically, edit product fields, toggle wallet/maintenance, manage user wallet & ban", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Boss" };
    const user = { id: 501, first_name: "Tara", username: "tara_x" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(user, "/start fa"));

    // Change shop name & currency & card number from Admin Panel
    await handleCallback(h.env, makeCb(admin, "adm:sete:snf"));
    await handleMessage(h.env, makeMsg(admin, "دیجی‌شاپ <جدید>"));
    await handleCallback(h.env, makeCb(admin, "adm:sete:cf"));
    await handleMessage(h.env, makeMsg(admin, "تتر"));
    await handleCallback(h.env, makeCb(admin, "adm:sete:pc"));
    await handleMessage(h.env, makeMsg(admin, "6037-9911-2222-3333"));

    // User opens main menu -> sees updated escaped shop name!
    h.clearCalls();
    await handleMessage(h.env, makeMsg(user, "/start"));
    assert.match(h.calls[0].body.text, /دیجی‌شاپ &lt;جدید&gt;/);

    // Toggle maintenance mode ON -> blocks user, allows admin
    await handleCallback(h.env, makeCb(admin, "adm:sett:mm"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(user, "/profile"));
    assert.match(h.calls[0].body.text, /به‌روزرسانی/);

    h.clearCalls();
    await handleMessage(h.env, makeMsg(admin, "/admin"));
    assert.match(h.calls[0].body.text, /پنل مدیریت/);

    // Turn maintenance OFF
    await handleCallback(h.env, makeCb(admin, "adm:sett:mm"));

    // Admin adds a new product with direct photo upload (rejecting invalid price "120abc" first)
    await handleCallback(h.env, makeCb(admin, "adm:add"));
    await handleMessage(h.env, makeMsg(admin, "اشتراک ویژه"));
    await handleMessage(h.env, makeMsg(admin, "VIP Plan"));
    await handleMessage(h.env, makeMsg(admin, "توضیح فارسی"));
    await handleMessage(h.env, makeMsg(admin, "English desc"));
    await handleMessage(h.env, makeMsg(admin, "120abc")); // rejected!
    await handleMessage(h.env, makeMsg(admin, "۷۵٬۰۰۰")); // Persian digits accepted!
    await handleMessage(h.env, makeMsg(admin, "15")); // stock
    await handleMessage(
      h.env,
      makeMsg(admin, undefined, {
        text: undefined,
        photo: [{ file_id: "AgACAgQAAxkBAAIBVipPhotoFileId123456" }],
      })
    );
    const added = await h.DB.prepare("SELECT * FROM products WHERE id = 4").first();
    assert.equal(added.name_fa, "اشتراک ویژه");
    assert.equal(added.price, 75000);
    assert.equal(added.stock, 15);
    assert.equal(added.image_url, "AgACAgQAAxkBAAIBVipPhotoFileId123456");

    // Admin edits product price
    await handleCallback(h.env, makeCb(admin, "adm:pe:4:pr"));
    await handleMessage(h.env, makeMsg(admin, "80000"));
    const edited = await h.DB.prepare("SELECT price FROM products WHERE id = 4").first();
    assert.equal(edited.price, 80000);

    // Admin credits & debits user wallet
    await handleCallback(h.env, makeCb(admin, "adm:uadd:501"));
    await handleMessage(h.env, makeMsg(admin, "50000\nهدیه خوش‌آمد"));
    let u = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 501").first();
    assert.equal(u.wallet_balance, 50000);

    // Debit exceeding balance must fail cleanly
    await handleCallback(h.env, makeCb(admin, "adm:usub:501"));
    await handleMessage(h.env, makeMsg(admin, "99999"));
    u = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 501").first();
    assert.equal(u.wallet_balance, 50000);
    await handleMessage(h.env, makeMsg(admin, "20000\nتعدیل"));
    u = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 501").first();
    assert.equal(u.wallet_balance, 30000);

    // Admin bans user -> user rejected on message
    await handleCallback(h.env, makeCb(admin, "adm:uban:501"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(user, "/start"));
    assert.match(h.calls[0].body.text, /مسدود/);
  } finally {
    h.restore();
  }
});

// ---------------- Safe Batched Broadcast Tests ----------------

test("Broadcast: escapes HTML chars, marks 403 users as is_blocked=1, and batches > BROADCAST_BATCH_SIZE users", async () => {
  const blockedId = 1005;
  const h = createHarness({ blockedUsers: new Set([blockedId]) });
  try {
    const admin = { id: 100, first_name: "Boss" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));

    // Insert 35 users (> BROADCAST_BATCH_SIZE = 30)
    const totalUsers = BROADCAST_BATCH_SIZE + 5;
    for (let i = 1; i <= totalUsers; i++) {
      await h.DB.prepare("INSERT INTO users (id, first_name, language_code) VALUES (?, ?, 'fa')")
        .bind(1000 + i, `U${i}`)
        .run();
    }

    await handleCallback(h.env, makeCb(admin, "adm:bc"));
    await handleMessage(h.env, makeMsg(admin, "تخفیف <50% برای شما & دوستان!"));

    // Batch 1 (30 users)
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:bcsend"));
    const sent1 = h.calls.filter((c) => c.method === "sendMessage" && c.body.chat_id >= 1001);
    assert.equal(sent1.length, BROADCAST_BATCH_SIZE);
    assert.equal(sent1[0].body.text, "تخفیف &lt;50% برای شما &amp; دوستان!");

    // Blocked user marked is_blocked = 1
    const blk = await h.DB.prepare("SELECT is_blocked FROM users WHERE id = ?").bind(blockedId).first();
    assert.equal(blk.is_blocked, 1);

    // Progress message prompts to send remaining 5
    const progress = h.calls.find((c) => c.method === "editMessageText");
    assert.match(progress.body.text, /باقی‌مانده: <b>5<\/b>/);

    // Batch 2 (remaining 5 users)
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:bcnext"));
    const sent2 = h.calls.filter((c) => c.method === "sendMessage" && c.body.chat_id >= 1001);
    assert.equal(sent2.length, 5);
    const done = h.calls.find((c) => c.method === "editMessageText");
    assert.match(done.body.text, /ارسال همگانی کامل شد/);
  } finally {
    h.restore();
  }
});

// ---------------- Additional Edge-Case Tests ----------------

test("Edge cases: Persian user search, non-admin auth guard, safe product delete, wallet instant referral commission & caption cap", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin" };
    const ali = { id: 601, first_name: "علی", username: "ali_user" };
    const sara = { id: 602, first_name: "سارا", username: "sara_user" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(ali, "/start fa"));
    await handleMessage(h.env, makeMsg(sara, "/start ref_601"));
    await handleCallback(h.env, makeCb(sara, "lang:fa"));

    // Non-admin attempting admin callback is rejected
    h.clearCalls();
    await handleCallback(h.env, makeCb(ali, "adm:stats"));
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].method, "answerCallbackQuery");
    assert.equal(h.calls[0].body.show_alert, true);

    // Group chat messages are ignored
    h.clearCalls();
    await handleMessage(h.env, {
      message_id: 9,
      from: { id: 601, is_bot: false, first_name: "علی" },
      chat: { id: -100999, type: "supergroup" },
      text: "/start",
    });
    assert.equal(h.calls.length, 0);

    // Persian name search matches ONLY سارا, NOT علی!
    await handleCallback(h.env, makeCb(admin, "adm:usearch"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(admin, "سارا"));
    const kbRows = h.calls[0].body.reply_markup.inline_keyboard;
    const hitButtons = kbRows.flat().filter((b) => b.callback_data?.startsWith("adm:u:"));
    assert.equal(hitButtons.length, 1);
    assert.equal(hitButtons[0].callback_data, "adm:u:602");

    // Credit Sara's wallet & test instant wallet purchase referral commission (5% of 100,000 = 5,000)
    await h.DB.prepare("UPDATE users SET wallet_balance = 150000 WHERE id = 602").run();
    await handleCallback(h.env, makeCb(sara, "cfm:1:1:w:inst0001"));
    const aliBal = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 601").first();
    assert.equal(aliBal.wallet_balance, 10000); // 5,000 signup + 5,000 instant wallet commission

    // Insufficient wallet balance leaves stock & wallet untouched
    h.clearCalls();
    await handleCallback(h.env, makeCb(sara, "cfm:2:1:w:inst0002")); // 250,000 > 50,000 remaining
    const p2 = await h.DB.prepare("SELECT stock FROM products WHERE id = 2").first();
    assert.equal(p2.stock, 50);
    const saraBal = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 602").first();
    assert.equal(saraBal.wallet_balance, 50000);

    // Safe delete: product 1 HAS an order -> cannot delete; product 3 has NO orders -> deleted!
    await handleCallback(h.env, makeCb(admin, "adm:pdelc:1"));
    assert.ok(await h.DB.prepare("SELECT id FROM products WHERE id = 1").first());
    await handleCallback(h.env, makeCb(admin, "adm:pdelc:3"));
    assert.equal(await h.DB.prepare("SELECT id FROM products WHERE id = 3").first(), null);

    // Very long HTML-entity-heavy description on photo product stays <= 1024 chars!
    await h.DB.prepare("UPDATE products SET image_url = 'https://cdn.example/big.jpg', description_fa = ? WHERE id = 2")
      .bind("&".repeat(500))
      .run();
    h.clearCalls();
    await handleCallback(h.env, makeCb(sara, "prod:2"));
    const photoCall = h.calls.find((c) => c.method === "sendPhoto");
    assert.ok(photoCall);
    assert.ok(photoCall.body.caption.length <= 1024, `caption length ${photoCall.body.caption.length} > 1024`);

    // Top-up rejection leaves balance unchanged
    await handleCallback(h.env, makeCb(sara, "wal:amt:50000"));
    await handleMessage(h.env, makeMsg(sara, "fake tracking 000"));
    await handleCallback(h.env, makeCb(admin, "adm:trej:1"));
    const saraAfterRej = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 602").first();
    assert.equal(saraAfterRej.wallet_balance, 50000);
    const reqRow = await h.DB.prepare("SELECT status FROM topup_requests WHERE id = 1").first();
    assert.equal(reqRow.status, "rejected");
  } finally {
    h.restore();
  }
});

test("All static t(lang, 'key') calls reference valid i18n keys", () => {
  const files = ["index", "views", "admin", "keyboards", "settings-schema", "telegram", "db"];
  const missing = [];
  for (const name of files) {
    const src = fs.readFileSync(path.join(ROOT, "src", `${name}.js`), "utf8");
    for (const m of src.matchAll(/\bt\([^,]+,\s*"([a-z0-9_]+)"/g)) {
      if (!(m[1] in texts.fa)) missing.push(`${name}.js: ${m[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("Auto-migration: unmigrated v1 D1 database self-heals on first button click without losing data", async () => {
  const v1Sql = `
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, last_name TEXT,
      language_code TEXT DEFAULT 'fa', is_blocked INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE products (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name_fa TEXT NOT NULL, name_en TEXT NOT NULL,
      description_fa TEXT DEFAULT '', description_en TEXT DEFAULT '',
      price INTEGER NOT NULL DEFAULT 0, image_url TEXT DEFAULT '',
      stock INTEGER DEFAULT 9999, is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1, total_price INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE user_state (
      user_id INTEGER PRIMARY KEY, state TEXT NOT NULL, step INTEGER NOT NULL DEFAULT 0,
      data TEXT DEFAULT '{}', updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO users (id, username, first_name, language_code) VALUES (100, 'boss', 'Admin', 'fa');
    INSERT INTO users (id, username, first_name, language_code) VALUES (777, 'legacy', 'Omid', 'fa');
    INSERT INTO products (name_fa, name_en, price, stock, is_active) VALUES ('کالای قدیم', 'Old Item', 40000, 12, 1);
    INSERT INTO orders (user_id, product_id, quantity, total_price, status) VALUES (777, 1, 1, 40000, 'paid');
  `;
  const h = createHarness({ initialSql: v1Sql });
  try {
    const admin = { id: 100, first_name: "Admin", username: "boss" };
    const user = { id: 777, first_name: "Omid", username: "legacy" };

    // Tap EVERY core button directly against the unmigrated v1 DB!
    for (const data of [
      "menu:profile",
      "menu:wallet",
      "wal:topup",
      "wal:tx:0",
      "wal:reqs:0",
      "menu:ref",
      "ref:list:0",
      "menu:shop",
      "prod:1",
      "ord:1:1",
      "menu:orders",
      "menu:about",
      "menu:help",
      "menu:support",
      "menu:lang",
      "lang:en",
      "lang:fa",
      "menu:main",
      // Legacy v1 button callback_data aliases
      "shop:page:0",
      "product:1",
      "order:1",
      "confirm_order:1",
    ]) {
      h.clearCalls();
      await handleCallback(h.env, makeCb(user, data));
      const answers = h.calls.filter((c) => c.method === "answerCallbackQuery");
      assert.equal(answers.length, 1, `Expected 1 answerCallbackQuery for user button "${data}"`);
      assert.ok(
        h.calls.some((c) => c.method === "editMessageText" || c.method === "sendMessage" || c.method === "sendPhoto"),
        `Expected view render for user button "${data}"`
      );
    }

    // Tap EVERY admin button (including legacy v1 admin:* buttons & every settings group)
    for (const data of [
      "menu:admin",
      "adm:stats",
      "adm:prods:0",
      "adm:p:1",
      "adm:pe:1:pr",
      "adm:cancel",
      "adm:ords:a:0",
      "adm:ords:p:0",
      "adm:ords:d:0",
      "adm:ords:c:0",
      "adm:o:1",
      "adm:tops:p:0",
      "adm:tops:a:0",
      "adm:usrs:0",
      "adm:u:777",
      "adm:utx:777:0",
      "adm:set",
      "adm:setg:gen",
      "adm:setg:txt",
      "adm:setg:pay",
      "adm:setg:ref",
      "adm:setg:sys",
      "adm:bc",
      "adm:cancel",
      // Legacy v1 admin buttons
      "admin:stats",
      "admin:products",
      "admin:orders",
      "admin:del:1",
      "admin:add",
      "admin:cancel_state",
      "admin:broadcast",
      "adm:cancel",
    ]) {
      h.clearCalls();
      await handleCallback(h.env, makeCb(admin, data));
      const answers = h.calls.filter((c) => c.method === "answerCallbackQuery");
      assert.equal(answers.length, 1, `Expected 1 answerCallbackQuery for admin button "${data}"`);
      assert.ok(
        h.calls.some((c) => c.method === "editMessageText" || c.method === "sendMessage" || c.method === "sendPhoto"),
        `Expected view render for admin button "${data}"`
      );
    }

    // Existing v1 order preserved
    const ord = await h.DB.prepare("SELECT total_price, status, payment_method FROM orders WHERE id = 1").first();
    assert.equal(ord.total_price, 40000);
    assert.equal(ord.status, "paid");
    assert.equal(ord.payment_method, "manual");
  } finally {
    h.restore();
  }
});

test("Auto-migration: completely empty D1 database initializes automatically", async () => {
  const h = createHarness({ initialSql: "" });
  try {
    const user = { id: 888, first_name: "Fresh" };
    await handleMessage(h.env, makeMsg(user, "/start fa"));
    assert.ok(h.calls.some((c) => c.method === "sendPhoto"));
    h.clearCalls();
    await handleCallback(h.env, makeCb(user, "menu:profile"));
    assert.equal(h.calls.filter((c) => c.method === "answerCallbackQuery").length, 1);
    assert.ok(h.calls.some((c) => c.method === "editMessageText"));
  } finally {
    h.restore();
  }
});

test("Resilience: callback exception alerts admin, old inaccessible msg sends new msg, menu:* clears stale state", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));

    // Navigating to menu:main clears stale user_state
    await handleCallback(h.env, makeCb(admin, "wal:custom"));
    let st = await h.DB.prepare("SELECT state FROM user_state WHERE user_id = 100").first();
    assert.equal(st.state, "topup_amount");
    await handleCallback(h.env, makeCb(admin, "menu:main"));
    st = await h.DB.prepare("SELECT state FROM user_state WHERE user_id = 100").first();
    assert.equal(st, null);

    // Inaccessible message (date === 0) skips editMessageText and uses sendMessage directly
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "menu:shop", { date: 0, text: undefined }));
    assert.ok(!h.calls.some((c) => c.method === "editMessageText"));
    assert.ok(h.calls.some((c) => c.method === "sendMessage"));

    // Unexpected DB error inside callback STILL calls answerCallbackQuery with diagnostic alert for admin
    const brokenEnv = {
      ...h.env,
      DB: {
        prepare() {
          throw new Error("boom_db_failure");
        },
      },
    };
    h.clearCalls();
    await handleCallback(brokenEnv, makeCb(admin, "menu:admin"));
    const ans = h.calls.find((c) => c.method === "answerCallbackQuery");
    assert.ok(ans);
    assert.equal(ans.body.show_alert, true);
    assert.match(ans.body.text, /boom_db_failure/);
  } finally {
    h.restore();
  }
});

test("HTML parse error fallback retries cleanly without parse_mode", async () => {
  const h = createHarness();
  const prevFetch = globalThis.fetch;
  let sawPlainRetry = false;
  globalThis.fetch = async (url, opts) => {
    const method = String(url).split("/").pop();
    const body = opts?.body ? JSON.parse(opts.body) : {};
    if (method === "editMessageText" && body.parse_mode === "HTML") {
      return Response.json(
        { ok: false, error_code: 400, description: "Bad Request: can't parse entities: test" },
        { status: 400 }
      );
    }
    if (method === "editMessageText" && !body.parse_mode) {
      sawPlainRetry = true;
      assert.doesNotMatch(body.text, /<b>|<\/b>/);
    }
    return prevFetch(url, opts);
  };
  try {
    const user = { id: 901, first_name: "Test" };
    await handleMessage(h.env, makeMsg(user, "/start fa"));
    await handleCallback(h.env, makeCb(user, "menu:help"));
    assert.equal(sawPlainRetry, true);
  } finally {
    globalThis.fetch = prevFetch;
    h.restore();
  }
});

test("Manual delivery: 1-tap order approve+deliver copies multiple files/messages without forward tag & tracks count", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin" };
    const buyer = { id: 301, first_name: "Sara", username: "sara_k" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(buyer, "/start en"));

    // Buyer creates a manual pending order
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:m:deliv1"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders").first().then((row) => row.c), 0);
    await handleMessage(h.env, makeMsg(buyer, "TRACK-DELIVERY-1"));
    const adminNotif = h.calls.find((c) => c.method === "sendMessage" && String(c.body.chat_id) === "100");
    assert.ok(adminNotif);
    const notifButtons = adminNotif.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(notifButtons.includes("adm:opayd:1"), "Pending order notification should include 1-tap approve+deliver");

    // Admin taps 1-tap approve + deliver
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:opayd:1"));
    assert.equal(h.calls.filter((c) => c.method === "answerCallbackQuery").length, 1);
    const st = await h.DB.prepare("SELECT state, data FROM user_state WHERE user_id = 100").first();
    assert.equal(st.state, "admin_deliver");
    assert.equal(JSON.parse(st.data).orderId, 1);

    // Admin sends a document file (no text!)
    h.clearCalls();
    await handleMessage(
      h.env,
      makeMsg(admin, "", {
        message_id: 701,
        text: undefined,
        document: { file_id: "DOC_ZIP_123", file_name: "product.zip" },
      })
    );
    const headers1 = h.calls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 301);
    assert.equal(headers1.length, 1, "Buyer should receive English delivery header once");
    assert.match(headers1[0].body.text, /Delivery for Order #1/);
    const copies1 = h.calls.filter((c) => c.method === "copyMessage" && c.body.chat_id === 301);
    assert.equal(copies1.length, 1);
    assert.equal(copies1[0].body.from_chat_id, 100);
    assert.equal(copies1[0].body.message_id, 701);

    // Admin sends a second follow-up text (password/license key)
    h.clearCalls();
    await handleMessage(h.env, makeMsg(admin, "PASS: xyz-999", { message_id: 702 }));
    const headers2 = h.calls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 301);
    assert.equal(headers2.length, 0, "Header must NOT be repeated for subsequent items");
    const copies2 = h.calls.filter((c) => c.method === "copyMessage" && c.body.chat_id === 301);
    assert.equal(copies2.length, 1);
    assert.equal(copies2[0].body.message_id, 702);

    // DB tracks delivery_count = 2 and delivered_at
    const ord = await h.DB.prepare("SELECT status, delivery_count, delivered_at FROM orders WHERE id = 1").first();
    assert.equal(ord.status, "paid");
    assert.equal(ord.delivery_count, 2);
    assert.ok(ord.delivered_at);

    // Admin finishes delivery -> returns to order detail showing delivery count
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:deldone"));
    const cleared = await h.DB.prepare("SELECT state FROM user_state WHERE user_id = 100").first();
    assert.equal(cleared, null);
    const detail = h.calls.find((c) => c.method === "editMessageText" && c.body.chat_id === 100);
    assert.ok(detail);
    assert.match(detail.body.text, /2 مورد/);

    // Buyer sees delivered badge in My Orders
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "menu:orders"));
    const buyerOrders = h.calls.find((c) => c.method === "editMessageText" && c.body.chat_id === 301);
    assert.match(buyerOrders.body.text, /Delivered/);
  } finally {
    h.restore();
  }
});

test("Manual delivery: top-up receipt approve+deliver, direct user send & blocked user handling", async () => {
  const blockedUsers = new Set([402]);
  const h = createHarness({ blockedUsers });
  try {
    const admin = { id: 100, first_name: "Admin" };
    const user = { id: 401, first_name: "Reza" };
    const blocked = { id: 402, first_name: "Ghost" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(user, "/start fa"));
    await handleMessage(h.env, makeMsg(blocked, "/start fa"));

    // User submits a top-up receipt photo (enough to cover demo product #1)
    await handleCallback(h.env, makeCb(user, "wal:amt:250000"));
    h.clearCalls();
    await handleMessage(
      h.env,
      makeMsg(user, "", {
        message_id: 21,
        text: undefined,
        caption: "Ref 884422",
        photo: [{ file_id: "RECEIPT_PHOTO_1" }],
      })
    );
    const adminPhoto = h.calls.find((c) => c.method === "sendPhoto" && String(c.body.chat_id) === "100");
    assert.ok(adminPhoto);
    const topBtns = adminPhoto.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(topBtns.includes("adm:tappd:1"), "Top-up receipt notification should include approve+deliver button");

    // Admin taps 1-tap approve receipt + deliver
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:tappd:1", { photo: [{ file_id: "RECEIPT_PHOTO_1" }] }));
    const uRow = await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 401").first();
    assert.equal(uRow.wallet_balance, 250000);

    // Admin sends a product photo/file to user 401
    h.clearCalls();
    await handleMessage(h.env, makeMsg(admin, "کد هدیه: ABC-123", { message_id: 801 }));
    assert.equal(h.calls.filter((c) => c.method === "copyMessage" && c.body.chat_id === 401).length, 1);

    // Finish -> returns to approved top-up receipt detail which also includes send file button
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:deldone"));
    const reopened = h.calls.find((c) => c.method === "sendPhoto" && String(c.body.chat_id) === "100");
    assert.ok(reopened);
    const reopenedBtns = reopened.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(reopenedBtns.includes("adm:usend:401:t:1"));

    // Instant wallet purchase notifies admin with direct deliver button
    h.clearCalls();
    await handleCallback(h.env, makeCb(user, "cfm:1:1:w:waldeliv1"));
    const wNotif = h.calls.find((c) => c.method === "sendMessage" && String(c.body.chat_id) === "100");
    assert.ok(wNotif);
    const wBtns = wNotif.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(wBtns.includes("adm:odel:1"), "Wallet-paid order notification should include deliver button");

    // Direct delivery to a blocked user clears state and marks is_blocked=1
    await handleCallback(h.env, makeCb(admin, "adm:usend:402:u:0"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(admin, "hello", { message_id: 901 }));
    const st = await h.DB.prepare("SELECT state FROM user_state WHERE user_id = 100").first();
    assert.equal(st, null);
    const bRow = await h.DB.prepare("SELECT is_blocked FROM users WHERE id = 402").first();
    assert.equal(bRow.is_blocked, 1);
    const warn = h.calls.find((c) => c.method === "sendMessage" && c.body.chat_id === 100);
    assert.match(warn.body.text, /بلاک/);
  } finally {
    h.restore();
  }
});

test("Product min_qty & toggleable usage duration (1..30 days): validation, clamping, server guard & order snapshot", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin" };
    const buyer = { id: 501, first_name: "Mina" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(buyer, "/start fa"));

    // 1) Admin edits min_qty -> rejects 0, accepts Persian digit ۵ (5)
    await handleCallback(h.env, makeCb(admin, "adm:pe:1:mq"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(admin, "0"));
    assert.match(h.calls.find((c) => c.method === "sendMessage").body.text, /1 تا 9999/);
    await handleMessage(h.env, makeMsg(admin, "۵"));
    let p = await h.DB.prepare("SELECT min_qty, duration_enabled, duration_days FROM products WHERE id = 1").first();
    assert.equal(p.min_qty, 5);
    assert.equal(p.duration_enabled, 0);

    // 2) Admin configures usage duration via preset (15) -> auto-enables
    await handleCallback(h.env, makeCb(admin, "adm:pe:1:dd"));
    await handleCallback(h.env, makeCb(admin, "adm:pdset:1:15"));
    p = await h.DB.prepare("SELECT duration_enabled, duration_days FROM products WHERE id = 1").first();
    assert.equal(p.duration_enabled, 1);
    assert.equal(p.duration_days, 15);

    // 3) Admin edits duration via typed text -> rejects 0 & 31, accepts ۲۱ (21)
    await handleCallback(h.env, makeCb(admin, "adm:pe:1:dd"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(admin, "31"));
    assert.match(h.calls.find((c) => c.method === "sendMessage").body.text, /1 تا 30/);
    await handleMessage(h.env, makeMsg(admin, "0"));
    await handleMessage(h.env, makeMsg(admin, "۲۱"));
    p = await h.DB.prepare("SELECT duration_enabled, duration_days FROM products WHERE id = 1").first();
    assert.equal(p.duration_enabled, 1);
    assert.equal(p.duration_days, 21);

    // 4) Toggle duration OFF then back ON
    await handleCallback(h.env, makeCb(admin, "adm:pdtog:1"));
    p = await h.DB.prepare("SELECT duration_enabled FROM products WHERE id = 1").first();
    assert.equal(p.duration_enabled, 0);
    await handleCallback(h.env, makeCb(admin, "adm:pdtog:1"));
    p = await h.DB.prepare("SELECT duration_enabled FROM products WHERE id = 1").first();
    assert.equal(p.duration_enabled, 1);

    // 5) Buyer views product: shows min_qty=5, duration=21, order button starts at ord:1:5
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "prod:1"));
    const prodView = h.calls.find((c) => c.method === "editMessageText" || c.method === "sendMessage");
    assert.match(prodView.body.text, /حداقل تعداد خرید.*5/);
    assert.match(prodView.body.text, /21 روز/);
    const prodBtns = prodView.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(prodBtns.includes("ord:1:5"));

    // 6) Buyer requesting qty=2 clamps to 5 in confirm screen, and forged cfm:1:2 is blocked server-side
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "ord:1:2"));
    const cfmView = h.calls.find((c) => c.method === "editMessageText");
    assert.match(cfmView.body.text, /تعداد: <b>5<\/b>/);

    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "cfm:1:2:m:toolow1"));
    const alert = h.calls.find((c) => c.method === "answerCallbackQuery");
    assert.equal(alert.body.show_alert, true);
    assert.match(alert.body.text, /5/);
    const orderCount = await h.DB.prepare("SELECT COUNT(*) AS c FROM orders").first();
    assert.equal(orderCount.c, 0);

    // 7) Valid order at qty=5 snapshots duration_days=21 even if admin later turns duration OFF
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "cfm:1:5:m:validmin5"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders").first().then((row) => row.c), 0);
    await handleMessage(h.env, makeMsg(buyer, "TRACK-MINIMUM-5"));
    const adminNotif = h.calls.find((c) => c.method === "sendMessage" && String(c.body.chat_id) === "100");
    assert.match(adminNotif.body.text, /21 روز/);
    await handleCallback(h.env, makeCb(admin, "adm:pdtog:1")); // turn OFF now
    const ord = await h.DB.prepare("SELECT quantity, duration_days FROM orders WHERE id = 1").first();
    assert.equal(ord.quantity, 5);
    assert.equal(ord.duration_days, 21);

    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "menu:orders"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /21 روز/);

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:o:1"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /21 روز/);

    // 8) When stock < min_qty (3 < 5), product cannot be ordered
    await h.DB.prepare("UPDATE products SET stock = 3 WHERE id = 1").run();
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "prod:1"));
    const oosView = h.calls.find((c) => c.method === "editMessageText" || c.method === "sendMessage");
    assert.match(oosView.body.text, /ناموجود/);
    const oosBtns = oosView.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(!oosBtns.some((d) => d.startsWith("ord:")));
  } finally {
    h.restore();
  }
});

test("Archive & Reset: moves orders & receipts into dated batch, preserves receipt photos, resets active stats, supports restore", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin" };
    const buyer = { id: 601, first_name: "Ali", username: "ali_test" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(buyer, "/start fa"));

    // Create 1 photo top-up (approved) + 1 text-only top-up (pending)
    await handleCallback(h.env, makeCb(buyer, "wal:amt:200000"));
    await handleMessage(
      h.env,
      makeMsg(buyer, "", {
        message_id: 31,
        text: undefined,
        caption: "Kart 112233",
        photo: [{ file_id: "RECEIPT_IMG_KEEP_1" }],
      })
    );
    await handleCallback(h.env, makeCb(admin, "adm:tapp:1"));

    await handleCallback(h.env, makeCb(buyer, "wal:amt:50000"));
    await handleMessage(h.env, makeMsg(buyer, "Tracking 998877", { message_id: 32 }));

    // Create 1 wallet-paid order + 1 pending manual order
    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:w:arcw1"));
    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:m:arcm1"));
    await handleMessage(h.env, makeMsg(buyer, "ARCHIVE-ORDER-RECEIPT"));

    const balBefore = (await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 601").first()).wallet_balance;

    // Open archive hub -> confirm reset all -> execute
    await handleCallback(h.env, makeCb(admin, "adm:arc"));
    await handleCallback(h.env, makeCb(admin, "adm:arcr:b"));
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arcrc:b"));
    const toast = h.calls.find((c) => c.method === "answerCallbackQuery");
    assert.equal(toast.body.show_alert, true);
    assert.match(toast.body.text, /2 سفارش/);
    assert.match(toast.body.text, /2 رسید/);

    // Active lists & counters are now 0
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:ords:a:0"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /0 مورد/);

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:tops:a:0"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /0 مورد/);

    // Stats show 0 active + archive footer with 1 photo
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:stats"));
    const statsText = h.calls.find((c) => c.method === "editMessageText").body.text;
    assert.match(statsText, /• کل: <b>0<\/b>/);
    assert.match(statsText, /درآمد واقعی \(پرداخت‌شده\): <b>0 تومان<\/b>/);
    assert.match(statsText, /بایگانی:/);
    assert.match(statsText, /📸 1/);

    // Wallet balance & buyer's own order history remain intact
    const balAfter = (await h.DB.prepare("SELECT wallet_balance FROM users WHERE id = 601").first()).wallet_balance;
    assert.equal(balAfter, balBefore);
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "menu:orders"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /#1/);

    // Clicking stale approve on archived pending order / topup is safely rejected
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:opay:2"));
    assert.equal(h.calls.find((c) => c.method === "answerCallbackQuery").body.show_alert, true);
    assert.equal((await h.DB.prepare("SELECT status FROM orders WHERE id = 2").first()).status, "pending");
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:tapp:2"));
    assert.equal(h.calls.find((c) => c.method === "answerCallbackQuery").body.show_alert, true);
    assert.equal((await h.DB.prepare("SELECT status FROM topup_requests WHERE id = 2").first()).status, "pending");

    // Batch list & detail show exact totals
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arcb:0"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /1 دسته/);
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arcbd:1"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /دسته بایگانی #1/);

    // Archived order list & detail
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arco:1:0"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /2 مورد/);
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:ao:1:1:0"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /بایگانی‌شده.*#1/);

    // Photo-only archive view lists only receipt #1 and opening it renders the EXACT saved receipt photo!
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arcp:0"));
    const photoList = h.calls.find((c) => c.method === "editMessageText");
    assert.match(photoList.body.text, /1 مورد/);
    const photoBtns = photoList.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(photoBtns.includes("adm:at:1:p:0"));

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:at:1:p:0"));
    const photoCall = h.calls.find((c) => c.method === "sendPhoto");
    assert.ok(photoCall, "Archived receipt must render saved photo via sendPhoto");
    assert.equal(photoCall.body.photo, "RECEIPT_IMG_KEEP_1");
    assert.match(photoCall.body.caption, /بایگانی‌شده/);

    // Empty reset alert when nothing active
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arcr:o"));
    assert.equal(h.calls.find((c) => c.method === "answerCallbackQuery").body.show_alert, true);

    // Restore batch returns all 2 orders + 2 receipts to active lists
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arcu:1"));
    const restToast = h.calls.find((c) => c.method === "answerCallbackQuery");
    assert.match(restToast.body.text, /2 سفارش/);
    assert.match(restToast.body.text, /2 رسید/);
    const batchLeft = await h.DB.prepare("SELECT COUNT(*) AS c FROM archive_batches").first();
    assert.equal(batchLeft.c, 0);

    // Reset orders only leaves topups active
    await handleCallback(h.env, makeCb(admin, "adm:arcrc:o"));
    const actOrd = await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE is_archived = 0").first();
    const actTop = await h.DB.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE is_archived = 0").first();
    assert.equal(actOrd.c, 0);
    assert.equal(actTop.c, 2);
  } finally {
    h.restore();
  }
});

test("Admin can permanently delete orders with receipts and purge archived orders/receipts", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin", language_code: "fa" };
    const buyer = { id: 612, first_name: "Archive Buyer", language_code: "fa" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(buyer, "/start fa"));

    const liveTopup = await h.DB.prepare(
      "INSERT INTO topup_requests (user_id, amount, receipt_file_id, receipt_text, status) VALUES (?, 30000, 'LIVE_TOPUP_RECEIPT', 'LIVE-TX', 'pending')"
    ).bind(buyer.id).run();
    const liveTopupId = liveTopup.meta.last_row_id;
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, `adm:t:${liveTopupId}`));
    let topupDetail = h.calls.find((call) => call.body?.reply_markup?.inline_keyboard)?.body;
    assert.ok(topupDetail.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === `adm:topdel:${liveTopupId}`));
    await handleCallback(h.env, makeCb(admin, `adm:topdel:${liveTopupId}`));
    await handleCallback(h.env, makeCb(admin, `adm:topdelc:${liveTopupId}`));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM topup_requests WHERE id = ?").bind(liveTopupId).first().then((row) => row.count), 0);

    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:m:full-del-1"));
    await handleMessage(h.env, makeMsg(buyer, "TX-DELETE"));
    await h.DB.prepare("UPDATE orders SET receipt_file_id = 'ORDER_RECEIPT_TO_DELETE', receipt_text = 'TX-DELETE' WHERE id = 1").run();
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:o:1"));
    let detail = h.calls.find((call) => call.method === "editMessageText").body;
    assert.ok(detail.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "adm:orderdel:1:0:0"));
    await handleCallback(h.env, makeCb(admin, "adm:orderdel:1:0:0"));
    await handleCallback(h.env, makeCb(admin, "adm:orderdelc:1:0:0"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM orders WHERE id = 1").first().then((row) => row.count), 0);

    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:m:full-del-2"));
    await handleMessage(h.env, makeMsg(buyer, "ARCHIVED-ORDER-TX"));
    await h.DB.prepare("UPDATE orders SET receipt_file_id = 'ARCHIVED_ORDER_RECEIPT' WHERE id = 2").run();
    const topup = await h.DB.prepare(
      "INSERT INTO topup_requests (user_id, amount, receipt_file_id, receipt_text, status) VALUES (?, 50000, 'ARCHIVED_TOPUP_RECEIPT', 'ARCH-TX', 'pending')"
    ).bind(buyer.id).run();
    const topupId = topup.meta.last_row_id;

    await handleCallback(h.env, makeCb(admin, "adm:arc"));
    await handleCallback(h.env, makeCb(admin, "adm:arcr:b"));
    await handleCallback(h.env, makeCb(admin, "adm:arcrc:b"));
    const archivedOrder = await h.DB.prepare("SELECT archive_batch_id FROM orders WHERE id = 2").first();
    const batchId = archivedOrder.archive_batch_id;

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, `adm:ao:2:${batchId}:0`));
    detail = h.calls.find((call) => call.method === "editMessageText").body;
    assert.ok(detail.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === `adm:orderdel:2:${batchId}:0`));
    await handleCallback(h.env, makeCb(admin, `adm:orderdel:2:${batchId}:0`));
    await handleCallback(h.env, makeCb(admin, `adm:orderdelc:2:${batchId}:0`));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM orders WHERE id = 2").first().then((row) => row.count), 0);
    assert.equal((await h.DB.prepare("SELECT topups_count, orders_count FROM archive_batches WHERE id = ?").bind(batchId).first()).topups_count, 1);

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, `adm:arcbd:${batchId}`));
    detail = h.calls.find((call) => call.method === "editMessageText").body;
    assert.ok(detail.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === `adm:arcdel:${batchId}`));
    await handleCallback(h.env, makeCb(admin, `adm:arcdel:${batchId}`));
    await handleCallback(h.env, makeCb(admin, `adm:arcdelc:${batchId}`));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM topup_requests WHERE id = ?").bind(topupId).first().then((row) => row.count), 0);
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM archive_batches WHERE id = ?").bind(batchId).first().then((row) => row.count), 0);

    await h.DB.prepare(
      "INSERT INTO topup_requests (user_id, amount, receipt_file_id, status) VALUES (?, 25000, 'GLOBAL_ARCHIVE_RECEIPT', 'pending')"
    ).bind(buyer.id).run();
    await handleCallback(h.env, makeCb(admin, "adm:arcr:t"));
    await handleCallback(h.env, makeCb(admin, "adm:arcrc:t"));
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arc"));
    detail = h.calls.find((call) => call.method === "editMessageText").body;
    assert.ok(detail.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "adm:arcdelall"));
    await handleCallback(h.env, makeCb(admin, "adm:arcdelall"));
    await handleCallback(h.env, makeCb(admin, "adm:arcdelallc"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM topup_requests WHERE is_archived = 1").first().then((row) => row.count), 0);
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM archive_batches").first().then((row) => row.count), 0);

    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:m:wipe-all-test"));
    await handleMessage(h.env, makeMsg(buyer, "WIPE-ORDER-RECEIPT"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM orders").first().then((row) => row.count), 1);
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:arc"));
    detail = h.calls.find((call) => call.method === "editMessageText").body;
    assert.ok(detail.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "adm:orderwipe"));
    await handleCallback(h.env, makeCb(admin, "adm:orderwipe"));
    await h.DB.prepare("INSERT INTO orders (user_id, product_id, quantity, total_price, payment_method, status) VALUES (?, 1, 1, 100000, 'manual', 'pending')").bind(buyer.id).run();
    await handleCallback(h.env, makeCb(admin, "adm:orderwipec:1"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM orders").first().then((row) => row.count), 2, "stale confirmation must not wipe newly arrived orders");
    await handleCallback(h.env, makeCb(admin, "adm:orderwipe"));
    await handleCallback(h.env, makeCb(admin, "adm:orderwipec:2"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM orders").first().then((row) => row.count), 0);
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS count FROM archive_batches").first().then((row) => row.count), 0);
  } finally {
    h.restore();
  }
});

test("Multi-section shop: set section count (0..30), rename/icon/sort, assign products, safe delete & buyer browsing", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin" };
    const buyer = { id: 701, first_name: "Nima" };
    await handleMessage(h.env, makeMsg(admin, "/start fa"));
    await handleMessage(h.env, makeMsg(buyer, "/start fa"));

    // Legacy menu:shop redirects to VPN storefront since general Shop is removed from buyer UI
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "menu:shop"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /خرید سرویس VPN/);

    // Admin sets section count to 3 via preset (adm:catcnts:3)
    await handleCallback(h.env, makeCb(admin, "adm:catcnt"));
    await handleCallback(h.env, makeCb(admin, "adm:catcnts:3"));
    let activeCount = (await h.DB.prepare("SELECT COUNT(*) AS c FROM categories WHERE is_active = 1").first()).c;
    assert.equal(activeCount, 3);

    // Rename section #1 (FA) & set icon 🎮 & sort_order 0
    await handleCallback(h.env, makeCb(admin, "adm:cate:1:nf"));
    await handleMessage(h.env, makeMsg(admin, "اکانت بازی"));
    await handleCallback(h.env, makeCb(admin, "adm:cate:1:ic"));
    await handleMessage(h.env, makeMsg(admin, "🎮"));
    await handleCallback(h.env, makeCb(admin, "adm:cate:1:so"));
    await handleMessage(h.env, makeMsg(admin, "0"));

    // Add a 4th section manually via wizard
    await handleCallback(h.env, makeCb(admin, "adm:catadd"));
    await handleMessage(h.env, makeMsg(admin, "اشتراک ویژه"));
    await handleMessage(h.env, makeMsg(admin, "VIP Plans"));
    activeCount = (await h.DB.prepare("SELECT COUNT(*) AS c FROM categories WHERE is_active = 1").first()).c;
    assert.equal(activeCount, 4);

    // Assign demo product #1 to section #1 (🎮 اکانت بازی)
    await handleCallback(h.env, makeCb(admin, "adm:pcat:1"));
    await handleCallback(h.env, makeCb(admin, "adm:pcats:1:1"));
    const p1 = await h.DB.prepare("SELECT category_id FROM products WHERE id = 1").first();
    assert.equal(p1.category_id, 1);

    // Lower section count via typed Persian digit ۲ -> keeps custom name & only deactivates extras
    await handleCallback(h.env, makeCb(admin, "adm:catcnt"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(admin, "99")); // rejected (> 30)
    assert.match(h.calls.find((c) => c.method === "sendMessage").body.text, /0 تا 30/);
    await handleMessage(h.env, makeMsg(admin, "۲"));
    activeCount = (await h.DB.prepare("SELECT COUNT(*) AS c FROM categories WHERE is_active = 1").first()).c;
    const totalCount = (await h.DB.prepare("SELECT COUNT(*) AS c FROM categories").first()).c;
    assert.equal(activeCount, 2);
    assert.equal(totalCount, 4);

    // Raise back to 3 -> re-activates existing row instead of creating duplicates!
    await handleCallback(h.env, makeCb(admin, "adm:catcnts:3"));
    assert.equal((await h.DB.prepare("SELECT COUNT(*) AS c FROM categories WHERE is_active = 1").first()).c, 3);
    assert.equal((await h.DB.prepare("SELECT COUNT(*) AS c FROM categories").first()).c, 4);

    // Buyer opens shop -> sees multi-section hub, uncategorized products & All Products
    h.clearCalls();
    // Legacy buyer shop:* callbacks redirect cleanly to VPN home (shop section removed)
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "menu:shop"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /خرید سرویس VPN/);
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "shop:cat:1:0"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /خرید سرویس VPN/);
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "shop:all:0"));
    assert.match(h.calls.find((c) => c.method === "editMessageText").body.text, /خرید سرویس VPN/);

    // Deleting section #1 keeps product #1 intact with category_id = NULL
    await handleCallback(h.env, makeCb(admin, "adm:catdelc:1"));
    const p1After = await h.DB.prepare("SELECT id, category_id FROM products WHERE id = 1").first();
    assert.ok(p1After);
    assert.equal(p1After.category_id, null);

    // Setting section count to 0 cleans up active categories
    await handleCallback(h.env, makeCb(admin, "adm:catcnts:0"));
    assert.equal((await h.DB.prepare("SELECT COUNT(*) AS c FROM categories WHERE is_active = 1").first()).c, 0);
  } finally {
    h.restore();
  }
});

test("27. Remove test-server UI; add volume and unlimited VPN flows and unrestricted server delete", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin", language_code: "fa" };
    const buyer = { id: 410, first_name: "Sara", username: "sara", language_code: "fa" };
    await handleMessage(h.env, makeMsg(admin, "/start"));
    await handleMessage(h.env, makeMsg(buyer, "/start"));

    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "menu:main"));
    const mainBtns = h.calls.find((c) => c.method === "editMessageText").body.reply_markup.inline_keyboard.flat();
    assert.equal(mainBtns.some((b) => b.callback_data === "vpn:tests"), false);
    assert.equal(mainBtns.some((b) => b.callback_data.startsWith("vpn:test:")), false);
    assert.ok(mainBtns.some((b) => b.callback_data === "menu:vpn"));

    // Any stale Test Server button opens the VPN purchase section and does not issue a link.
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "vpn:tests"));
    const legacyView = h.calls.find((c) => c.method === "editMessageText");
    assert.ok(legacyView);
    assert.match(legacyView.body.text, /خرید سرویس VPN/);
    assert.equal(h.calls.some((c) => c.method === "sendMessage" && String(c.body.text).includes("vless://")), false);

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "menu:admin"));
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:vpn:0"));
    let adminButtons = h.calls.find((c) => c.method === "editMessageText").body.reply_markup.inline_keyboard.flat();
    assert.ok(adminButtons.some((b) => b.callback_data === "adm:vpna:v"));
    assert.equal(adminButtons.some((b) => b.callback_data === "adm:vpna:u"), false);
    assert.ok(adminButtons.some((b) => b.callback_data === "adm:vpna:t"));
    assert.equal(adminButtons.some((b) => b.callback_data.startsWith("adm:vpnp")), false);

    // Add one server of each distinct type using its own management action.
    await handleCallback(h.env, makeCb(admin, "adm:vpna:v"));
    await handleMessage(h.env, makeMsg(admin, "سرور حجمی"));
    await handleMessage(h.env, makeMsg(admin, "Volume Server"));
    await handleMessage(h.env, makeMsg(admin, "2000"));
    await handleMessage(h.env, makeMsg(admin, "500"));

    await handleCallback(h.env, makeCb(admin, "adm:vpna:t"));
    await handleMessage(h.env, makeMsg(admin, "سرور نامحدود"));
    await handleMessage(h.env, makeMsg(admin, "Unlimited"));

    const servers = (await h.DB.prepare("SELECT * FROM vpn_servers ORDER BY id").all()).results;
    assert.equal(servers.length, 2, "no unlimited-economy server should be seeded or offered");
    const volumeServer = servers.find((s) => s.name_fa === "سرور حجمی");
    const unlimitedServer = servers.find((s) => s.name_fa === "سرور نامحدود");
    const tunnelServer = unlimitedServer;
    assert.equal(volumeServer.server_type, "volume");
    assert.equal(unlimitedServer.server_type, "tunnel");
    assert.equal(volumeServer.price_per_gb, 2000);
    assert.equal(volumeServer.price_per_day, 500);
    assert.equal(unlimitedServer.price_per_user_month, 0);
    for (const [months, prices] of Object.entries({
      1: [170000, 260000, 350000],
      2: [250000, 390000, 485000],
      3: [320000, 500000, 650000],
    })) {
      prices.forEach((price, index) => assert.equal(vpnUnlimitedPlanPrice(unlimitedServer, Number(months), index + 1), price));
    }

    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "menu:vpn"));
    const vpnButtons = h.calls.find((c) => c.method === "editMessageText").body.reply_markup.inline_keyboard.flat();
    for (const server of servers) {
      const button = vpnButtons.find((b) => b.callback_data === `vpn:s:${server.id}`);
      assert.equal(button.text, server.name_fa, "purchase buttons should show only the admin-entered name");
    }

    // Legacy custom prices/base fees do not affect the configured unlimited plan matrix.
    await h.DB.prepare("UPDATE vpn_servers SET base_price = 1234, price_per_user_month = 5000 WHERE id = ?").bind(unlimitedServer.id).run();

    // Volume purchase combines the selected data amount and days at the two admin-set rates.
    const volumeId = volumeServer.id;
    await handleCallback(h.env, makeCb(buyer, `vpn:s:${volumeId}`));
    await handleCallback(h.env, makeCb(buyer, `vpn:gb:${volumeId}`));
    await handleCallback(h.env, makeCb(buyer, `vpn:day:${volumeId}:5`));
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, `vpn:cfm:${volumeId}:5:3`));
    const volumeConfirm = h.calls.find((c) => c.method === "editMessageText").body;
    const volumePay = volumeConfirm.reply_markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith(`vpnb:${volumeId}:5:3:m:`));
    assert.ok(volumePay);
    await handleCallback(h.env, makeCb(buyer, volumePay.callback_data));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE vpn_server_id = ?").bind(volumeId).first().then((row) => row.c), 0);
    await handleMessage(h.env, makeMsg(buyer, "VPN-VOLUME-RECEIPT"));
    const volumeOrder = await h.DB.prepare("SELECT * FROM orders WHERE vpn_server_id = ?").bind(volumeId).first();
    assert.equal(volumeOrder.total_price, 11500); // (5 GB × 2,000) + (3 days × 500)
    assert.equal(volumeOrder.vpn_gb, 5);
    assert.equal(volumeOrder.duration_days, 3);

    // Unlimited plans select 1/2/3 months and 1/2/3 users from the configured price matrix.
    const unlimitedId = unlimitedServer.id;
    await handleCallback(h.env, makeCb(buyer, `vpn:s:${unlimitedId}`));
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, `vpn:um:${unlimitedId}`));
    const monthButtons = h.calls.find((c) => c.method === "editMessageText").body.reply_markup.inline_keyboard.flat();
    assert.ok(monthButtons.some((b) => b.callback_data === `vpn:uu:${unlimitedId}:2`));
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, `vpn:uu:${unlimitedId}:2`));
    const userButtons = h.calls.find((c) => c.method === "editMessageText").body.reply_markup.inline_keyboard.flat();
    assert.ok(userButtons.some((b) => b.callback_data === `vpn:ucfm:${unlimitedId}:2:3`));
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, `vpn:ucfm:${unlimitedId}:2:3`));
    const confirm = h.calls.find((c) => c.method === "editMessageText").body;
    assert.match(confirm.text, /نامحدود/);
    assert.match(confirm.text, /485,000/);
    assert.doesNotMatch(confirm.text, /<b>5,000 تومان/);
    assert.doesNotMatch(confirm.text, /1,234/);
    const payBtn = confirm.reply_markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith(`vpnub:${unlimitedId}:2:3:m:`));
    assert.ok(payBtn);
    await handleCallback(h.env, makeCb(buyer, payBtn.callback_data));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE vpn_server_id = ?").bind(unlimitedId).first().then((row) => row.c), 0);
    await handleMessage(h.env, makeMsg(buyer, "VPN-UNLIMITED-RECEIPT"));
    const priorOrder = await h.DB.prepare("SELECT * FROM orders WHERE vpn_server_id = ?").bind(unlimitedId).first();
    assert.equal(priorOrder.vpn_gb, 0);
    assert.equal(priorOrder.duration_days, 0);
    assert.equal(priorOrder.vpn_months, 2);
    assert.equal(priorOrder.vpn_users, 3);
    assert.equal(priorOrder.total_price, 485000);
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, "menu:orders"));
    const myOrders = h.calls.find((c) => c.method === "editMessageText").body.text;
    assert.match(myOrders, /2ماه/);
    assert.match(myOrders, /3کاربر/);

    // Delete confirmation remains available even when the server already has an order.
    await handleCallback(h.env, makeCb(admin, `adm:vpns:${unlimitedId}`));
    await handleCallback(h.env, makeCb(admin, `adm:vpndel:${unlimitedId}`));
    await handleCallback(h.env, makeCb(admin, `adm:vpndelc:${unlimitedId}`));
    assert.equal(await h.DB.prepare("SELECT id FROM vpn_servers WHERE id = ?").bind(unlimitedId).first(), null);
    assert.ok(await h.DB.prepare("SELECT id FROM orders WHERE id = ?").bind(priorOrder.id).first());
  } finally {
    h.restore();
  }
});

test("28. ensureSchema auto-migrates legacy DB with VPN tables & seeds starter servers once", async () => {
  const legacySql = `
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, last_name TEXT, language_code TEXT DEFAULT 'fa', is_blocked INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name_fa TEXT NOT NULL, name_en TEXT NOT NULL, price INTEGER NOT NULL DEFAULT 0, stock INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, product_id INTEGER NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, total_price INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  `;
  const h = createHarness({ initialSql: legacySql });
  try {
    const buyer = { id: 500, first_name: "Ali", language_code: "fa" };
    await handleMessage(h.env, makeMsg(buyer, "/start"));

    // Starter volume servers are seeded on upgrade; no removed economy-unlimited server is added.
    const orderCols = (await h.DB.prepare("PRAGMA table_info(orders)").all()).results.map((col) => col.name);
    assert.ok(orderCols.includes("vpn_months"));
    assert.ok(orderCols.includes("vpn_users"));
    const rows = (await h.DB.prepare("SELECT id, name_fa, flag, server_type, price_per_user_month FROM vpn_servers ORDER BY id ASC").all()).results;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].flag, "🇩🇪");
    assert.equal(rows[1].flag, "🇳🇱");
    assert.equal(rows[0].price_per_user_month, 0);

    // Deleting starter servers does NOT re-seed them on next ensureSchema run
    await h.DB.prepare("DELETE FROM vpn_servers").run();
    const seededFlag = await h.DB.prepare("SELECT value FROM settings WHERE key = 'vpn_seeded'").first();
    assert.equal(seededFlag?.value, "1");
    await handleMessage(h.env, makeMsg(buyer, "/vpn"));
    const afterRows = (await h.DB.prepare("SELECT id FROM vpn_servers").all()).results;
    assert.equal(afterRows.length, 0);
  } finally {
    h.restore();
  }
});

test("29. ensureSchema upgrades PR #7 vpn_test_links table cleanly preserving existing links & lifting 2-col unique index", async () => {
  const pr7Sql = SCHEMA_SQL.replace(
    /CREATE TABLE IF NOT EXISTS vpn_servers[\s\S]*?\);/,
    `CREATE TABLE IF NOT EXISTS vpn_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name_fa TEXT NOT NULL, name_en TEXT NOT NULL, flag TEXT DEFAULT '🌐',
      description_fa TEXT DEFAULT '', description_en TEXT DEFAULT '',
      price_per_gb INTEGER NOT NULL DEFAULT 3000, price_per_day INTEGER NOT NULL DEFAULT 0,
      base_price INTEGER NOT NULL DEFAULT 0, min_gb INTEGER NOT NULL DEFAULT 1,
      max_gb INTEGER NOT NULL DEFAULT 1000, min_days INTEGER NOT NULL DEFAULT 1,
      max_days INTEGER NOT NULL DEFAULT 30, sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );`
  ).replace(
    /CREATE TABLE IF NOT EXISTS vpn_test_links[\s\S]*?\);/,
    `CREATE TABLE IF NOT EXISTS vpn_test_links (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      link       TEXT NOT NULL,
      is_used    INTEGER NOT NULL DEFAULT 0,
      used_by    INTEGER,
      used_at    TEXT,
      used_date  TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );`
  )
    .replace(
      /CREATE INDEX IF NOT EXISTS idx_vpn_test_pool_v2.*?;/,
      "CREATE INDEX IF NOT EXISTS idx_vpn_test_pool ON vpn_test_links(is_used, id ASC);"
    )
    .replace(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_vpn_test_daily_srv.*?;/,
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_vpn_test_daily ON vpn_test_links(used_by, used_date) WHERE used_by IS NOT NULL AND used_date IS NOT NULL;"
    );

  const h = createHarness({ initialSql: pr7Sql });
  try {
    await h.DB.prepare(
      `INSERT INTO vpn_servers (name_fa, name_en, flag, price_per_gb) VALUES ('آلمان', 'DE', '🇩🇪', 2000), ('هلند', 'NL', '🇳🇱', 2000)`
    ).run();
    await h.DB.prepare(
      `INSERT INTO vpn_test_links (link, is_used) VALUES ('https://sub.example.com/old-1', 0), ('https://sub.example.com/old-2', 0)`
    ).run();

    const buyer = { id: 601, first_name: "Mina", language_code: "fa" };
    await handleMessage(h.env, makeMsg(buyer, "/start"));

    const migratedType = await h.DB.prepare("SELECT server_type FROM vpn_servers WHERE id = 1").first();
    assert.equal(migratedType.server_type, "volume", "old server rows should be auto-migrated as volume plans");

    // Existing PR #7 links stay usable across BOTH servers on the same day!
    const c1 = await claimVpnTestLink(h.env, { serverId: 1, userId: buyer.id });
    const c2 = await claimVpnTestLink(h.env, { serverId: 2, userId: buyer.id });
    assert.equal(c1.ok, true);
    assert.equal(c1.link, "https://sub.example.com/old-1");
    assert.equal(c2.ok, true);
    assert.equal(c2.link, "https://sub.example.com/old-2");
  } finally {
    h.restore();
  }
});








test("30. Admin can delete a top-up receipt and permanently delete a user with related data", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin", language_code: "fa" };
    const buyer = { id: 430, first_name: "Delete Me", username: "deleteme", language_code: "fa" };
    const other = { id: 431, first_name: "Other", language_code: "fa" };
    await handleMessage(h.env, makeMsg(admin, "/start"));
    await handleMessage(h.env, makeMsg(buyer, "/start"));
    await handleMessage(h.env, makeMsg(other, "/start"));
    const receipt = await h.DB.prepare(
      "INSERT INTO topup_requests (user_id, amount, receipt_file_id, receipt_text, status) VALUES (?, 10000, '', 'tracking-code', 'pending')"
    ).bind(buyer.id).run();
    const receiptId = receipt.meta.last_row_id;

    await handleCallback(h.env, makeCb(admin, `adm:t:${receiptId}`));
    let detail = h.calls.find((c) => c.method === "editMessageMedia");
    if (!detail) detail = h.calls.find((c) => c.method === "editMessageText");
    const detailButtons = detail.body.reply_markup.inline_keyboard.flat();
    assert.ok(detailButtons.some((b) => b.callback_data === `adm:trdel:${receiptId}`));
    await handleCallback(h.env, makeCb(admin, `adm:trdel:${receiptId}`));
    await handleCallback(h.env, makeCb(admin, `adm:trdelc:${receiptId}`));
    const retainedTopup = await h.DB.prepare("SELECT * FROM topup_requests WHERE id = ?").bind(receiptId).first();
    assert.equal(retainedTopup.receipt_file_id, "");
    assert.equal(retainedTopup.receipt_text, "");
    assert.equal(retainedTopup.status, "pending");

    await h.DB.prepare("INSERT INTO wallet_transactions (user_id, type, amount, balance_after) VALUES (?, 'credit', 1, 1)").bind(buyer.id).run();
    await h.DB.prepare("INSERT INTO referrals (referrer_id, referred_id) VALUES (?, ?)").bind(other.id, buyer.id).run();
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, `adm:u:${buyer.id}`));
    let profile = h.calls.find((c) => c.method === "editMessageText");
    assert.ok(profile.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === `adm:udel:${buyer.id}`));
    await handleCallback(h.env, makeCb(admin, `adm:udel:${buyer.id}`));
    await handleCallback(h.env, makeCb(admin, `adm:udelc:${buyer.id}`));

    assert.equal(await h.DB.prepare("SELECT id FROM users WHERE id = ?").bind(buyer.id).first(), null);
    assert.equal(await h.DB.prepare("SELECT id FROM topup_requests WHERE user_id = ?").bind(buyer.id).first(), null);
    assert.equal(await h.DB.prepare("SELECT id FROM wallet_transactions WHERE user_id = ?").bind(buyer.id).first(), null);
    assert.equal((await h.DB.prepare("SELECT referred_by FROM users WHERE id = ?").bind(other.id).first()).referred_by, null);
  } finally {
    h.restore();
  }
});

test("31. Existing volume VPN entries are upgraded to MRC retail prices once", async () => {
  const h = createHarness();
  try {
    const samples = [
      ["اقتصادی حجمی", "Volume Economy", 5000],
      ["وایرگارد + OpenVPN", "WireGuard + OpenVPN", 9000],
      ["فول تانل نیم‌بها چندسروره", "Full Tunnel Multi-server", 7000],
      ["نت ملی", "National Internet", 6500],
    ];
    for (const [nameFa, nameEn] of samples) {
      await h.DB.prepare(
        "INSERT INTO vpn_servers (name_fa, name_en, server_type, price_per_gb, price_per_day) VALUES (?, ?, 'volume', 3000, 1000)"
      ).bind(nameFa, nameEn).run();
    }

    const admin = { id: 100, first_name: "Admin", language_code: "fa" };
    await handleMessage(h.env, makeMsg(admin, "/start"));
    const rows = (await h.DB.prepare(
      "SELECT name_fa, price_per_gb, price_per_day FROM vpn_servers WHERE name_fa IN (?, ?, ?, ?) ORDER BY id"
    ).bind(...samples.map(([nameFa]) => nameFa)).all()).results;
    assert.deepEqual(rows.map((row) => [row.name_fa, row.price_per_gb, row.price_per_day]),
      samples.map(([nameFa, , price]) => [nameFa, price, 0]));

    const addedId = await createVpnServer(h.env, {
      name_fa: "وایرگارد + OpenVPN جدید",
      name_en: "New WireGuard + OpenVPN",
      server_type: "volume",
      price_per_gb: 1000,
      price_per_day: 500,
    });
    const added = await h.DB.prepare("SELECT price_per_gb, price_per_day FROM vpn_servers WHERE id = ?").bind(addedId).first();
    assert.deepEqual(added, { price_per_gb: 9000, price_per_day: 0 });

    await h.DB.prepare("UPDATE vpn_servers SET price_per_gb = 12345 WHERE name_fa = ?").bind(samples[0][0]).run();
    await handleMessage(h.env, makeMsg(admin, "/vpn"));
    const edited = await h.DB.prepare("SELECT price_per_gb FROM vpn_servers WHERE name_fa = ?").bind(samples[0][0]).first();
    assert.equal(edited.price_per_gb, 12345, "the one-time retail update should not overwrite later admin edits");
  } finally {
    h.restore();
  }
});


test("Admin price hub lets admins edit VPN tariffs from one organized panel", async () => {
  const h = createHarness();
  try {
    const admin = { id: 100, first_name: "Admin", language_code: "fa" };
    await handleMessage(h.env, makeMsg(admin, "/start"));
    await handleCallback(h.env, makeCb(admin, "adm:prices"));
    let view = h.calls.filter((call) => call.method === "editMessageText").at(-1).body;
    assert.match(view.text, /مدیریت قیمت‌ها/);
    assert.ok(view.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "adm:prices:vpn"));
    assert.ok(view.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "adm:prods:0"));

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:prices:vpn"));
    view = h.calls.filter((call) => call.method === "editMessageText").at(-1).body;
    assert.ok(view.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "adm:pricevpn:unlimited_1_1"));
    assert.ok(view.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "adm:pricevpn:unlimited_3_3"));
    assert.equal(view.reply_markup.inline_keyboard.flat().some((button) => button.callback_data.includes("economy_") || button.callback_data.includes("tunnel_")), false);

    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, "adm:pricevpn:unlimited_1_1"));
    assert.deepEqual(await h.DB.prepare("SELECT state, data FROM user_state WHERE user_id = ?").bind(admin.id).first(), { state: "edit_vpn_price", data: '{"key":"unlimited_1_1"}' });
    await handleMessage(h.env, makeMsg(admin, "123456"));
    const saved = await h.DB.prepare("SELECT value FROM settings WHERE key = ?").bind("vpn_price_unlimited_1_1").first();
    assert.equal(saved.value, "123456");
    view = h.calls.filter((call) => call.method === "sendMessage").at(-1).body;
    assert.match(view.text, /تعرفه‌های VPN/);
    assert.ok(view.reply_markup.inline_keyboard.flat().some((button) => button.text.includes("123,456")));
  } finally {
    h.restore();
  }
});

test("Card-transfer checkout shows destination and native copy buttons for shop and VPN orders", async () => {
  const h = createHarness();
  try {
    const buyer = { id: 516, first_name: "Buyer", language_code: "fa" };
    await handleMessage(h.env, makeMsg(buyer, "/start"));
    await h.DB.prepare("UPDATE settings SET value = ? WHERE key = 'payment_card'").bind("6037-0000-0000-1234").run();
    await h.DB.prepare("UPDATE settings SET value = ? WHERE key = 'payment_card_holder'").bind("Test Holder").run();

    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:m:cardshop1"));
    let view = h.calls.filter((call) => call.method === "editMessageText").at(-1).body;
    assert.match(view.text, /6037-0000-0000-1234/);
    assert.match(view.text, /Test Holder/);
    assert.match(view.text, /ثبت خرید پس از دریافت رسید/);
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE user_id = ?").bind(buyer.id).first().then((row) => row.c), 0);
    let buttons = view.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some((button) => button.copy_text?.text === "100000"));
    assert.ok(buttons.some((button) => button.copy_text?.text === "6037-0000-0000-1234"));
    await handleMessage(h.env, makeMsg(buyer, "SHOP-RECEIPT-TX"));
    const shopOrder = await h.DB.prepare("SELECT total_price, receipt_text FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 1").bind(buyer.id).first();
    assert.equal(shopOrder.total_price, 100000);
    assert.equal(shopOrder.receipt_text, "SHOP-RECEIPT-TX");

    const serverId = await createVpnServer(h.env, { name_fa: "سرور نامحدود خرید", name_en: "Unlimited purchase", server_type: "tunnel" });
    h.clearCalls();
    await handleCallback(h.env, makeCb(buyer, `vpnub:${serverId}:1:1:m:cardvpn1`));
    view = h.calls.filter((call) => call.method === "editMessageText").at(-1).body;
    assert.match(view.text, /6037-0000-0000-1234/);
    buttons = view.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some((button) => button.copy_text?.text === "170000"));
    assert.ok(buttons.some((button) => button.copy_text?.text === "6037-0000-0000-1234"));
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE user_id = ? AND vpn_server_id = ?").bind(buyer.id, serverId).first().then((row) => row.c), 0);
    await handleMessage(h.env, makeMsg(buyer, "VPN-RECEIPT-TX"));
    const vpnOrder = await h.DB.prepare("SELECT total_price, receipt_text FROM orders WHERE user_id = ? AND vpn_server_id = ?").bind(buyer.id, serverId).first();
    assert.equal(vpnOrder.total_price, 170000);
    assert.equal(vpnOrder.receipt_text, "VPN-RECEIPT-TX");
  } finally {
    h.restore();
  }
});


test("New-user welcome message uses the supplied MRC VPN marketing copy", () => {
  assert.match(texts.fa.welcome_new, /به دنیای خدمات MRC VPN خوش اومدی/);
  assert.match(texts.fa.welcome_new, /خرید انواع سرویس‌های VPN و گیمینگ/);
  assert.match(texts.fa.welcome_new, /کیفیت در کنار اعتماد/);
});

test("Card-transfer orders accept photo or tracking-code receipts and forward them to admins", async () => {
  const h = createHarness();
  try {
    const buyer = { id: 717, first_name: "Receipt Buyer", language_code: "fa" };
    await handleMessage(h.env, makeMsg(buyer, "/start fa"));

    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:m:receiptphoto"));
    let view = h.calls.filter((call) => call.method === "editMessageText").at(-1).body;
    assert.match(view.text, /ثبت خرید پس از دریافت رسید/);
    assert.equal(await h.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE user_id = ?").bind(buyer.id).first().then((row) => row.c), 0);

    h.clearCalls();
    await handleMessage(h.env, makeMsg(buyer, "", { photo: [{ file_id: "ORDER_RECEIPT_PHOTO" }], caption: "TX-Photo-7788" }));
    const photoOrderId = Number((await h.DB.prepare("SELECT id FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 1").bind(buyer.id).first()).id);
    let stored = await h.DB.prepare("SELECT receipt_file_id, receipt_text FROM orders WHERE id = ?").bind(photoOrderId).first();
    assert.equal(stored.receipt_file_id, "ORDER_RECEIPT_PHOTO");
    assert.equal(stored.receipt_text, "TX-Photo-7788");
    const forwardedPhoto = h.calls.find((call) => call.method === "sendPhoto" && String(call.body.chat_id) === "100" && call.body.photo === "ORDER_RECEIPT_PHOTO");
    assert.ok(forwardedPhoto, "Admin receives the attached payment receipt");
    assert.ok(forwardedPhoto.body.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === `adm:opay:${photoOrderId}`));
    assert.ok(h.calls.some((call) => call.method === "sendMessage" && String(call.body.chat_id) === String(buyer.id) && /رسید پرداخت سفارش/.test(call.body.text || "")));

    const admin = { id: 100, first_name: "Admin", language_code: "fa" };
    await handleCallback(h.env, makeCb(admin, `adm:o:${photoOrderId}`));
    view = h.calls.filter((call) => call.method === "editMessageText").at(-1).body;
    assert.ok(view.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === `adm:orp:${photoOrderId}`));
    h.clearCalls();
    await handleCallback(h.env, makeCb(admin, `adm:orp:${photoOrderId}`));
    assert.ok(h.calls.some((call) => call.method === "sendPhoto" && call.body.photo === "ORDER_RECEIPT_PHOTO"));

    await handleCallback(h.env, makeCb(buyer, "cfm:1:1:m:receipttext"));
    h.clearCalls();
    await handleMessage(h.env, makeMsg(buyer, "TRACKING-CODE-9911"));
    const textOrderId = Number((await h.DB.prepare("SELECT id FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 1").bind(buyer.id).first()).id);
    stored = await h.DB.prepare("SELECT receipt_file_id, receipt_text FROM orders WHERE id = ?").bind(textOrderId).first();
    assert.equal(stored.receipt_file_id, "");
    assert.equal(stored.receipt_text, "TRACKING-CODE-9911");
    assert.ok(h.calls.some((call) => call.method === "sendMessage" && String(call.body.chat_id) === "100" && /TRACKING-CODE-9911/.test(call.body.text || "")));
  } finally {
    h.restore();
  }
});
