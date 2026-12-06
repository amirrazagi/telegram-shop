// ============================================================
// Telegram Shop Bot — Cloudflare Workers (Free) + D1
// Bilingual FA/EN | Shop + Orders + Admin Panel + Broadcast
// Webhook: POST /webhook   |   Setup: GET /set-webhook?secret=...
// ============================================================

import { t, normalizeLang } from "./i18n.js";

const PAGE_SIZE = 5;

// ---------------- Helpers ----------------

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function fmtPrice(n) {
  const num = Number(n) || 0;
  return num.toLocaleString("en-US");
}

function shopName(env, lang) {
  return lang === "en"
    ? env.SHOP_NAME_EN || "My Shop 🛍️"
    : env.SHOP_NAME_FA || "فروشگاه من 🛍️";
}

function supportText(env) {
  return env.SUPPORT_USERNAME ? `@${String(env.SUPPORT_USERNAME).replace(/^@/, "")}` : "—";
}

function isAdmin(userId, env) {
  const ids = [env.ADMIN_ID, env.ADMIN_IDS]
    .filter(Boolean)
    .join(",")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.includes(String(userId));
}

async function tg(env, method, payload = {}) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is not set");
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    // Don't crash the worker on Telegram errors (e.g. user blocked the bot)
    console.error("Telegram API error", method, res.status, JSON.stringify(data));
  }
  return data;
}

function sendMessage(env, chatId, text, extra = {}) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
}

function editMessage(env, chatId, messageId, text, extra = {}) {
  return tg(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
}

// ---------------- Keyboards ----------------

function kb(rows) {
  return { reply_markup: { inline_keyboard: rows } };
}

function langKeyboard() {
  return kb([
    [
      { text: "🇮🇷 فارسی", callback_data: "lang:fa" },
      { text: "🇬🇧 English", callback_data: "lang:en" },
    ],
  ]);
}

function mainMenuKeyboard(env, lang, userId) {
  const rows = [
    [{ text: t(lang, "shop"), callback_data: "menu:shop" }],
    [
      { text: t(lang, "my_orders"), callback_data: "menu:orders" },
      { text: t(lang, "support"), callback_data: "menu:support" },
    ],
    [
      { text: t(lang, "about"), callback_data: "menu:about" },
      { text: t(lang, "help"), callback_data: "menu:help" },
    ],
    [{ text: "🌐 FA | EN", callback_data: "menu:lang" }],
  ];
  if (isAdmin(userId, env)) rows.push([{ text: t(lang, "admin_panel"), callback_data: "menu:admin" }]);
  return kb(rows);
}

function backKeyboard(lang, target = "menu:main") {
  return kb([[{ text: t(lang, "back"), callback_data: target }]]);
}

function adminKeyboard(lang) {
  return kb([
    [{ text: t(lang, "admin_stats"), callback_data: "admin:stats" }],
    [{ text: t(lang, "admin_add_product"), callback_data: "admin:add" }],
    [{ text: t(lang, "admin_products"), callback_data: "admin:products" }],
    [{ text: t(lang, "admin_orders"), callback_data: "admin:orders" }],
    [{ text: t(lang, "admin_broadcast"), callback_data: "admin:broadcast" }],
    [{ text: t(lang, "back"), callback_data: "menu:main" }],
  ]);
}

// ---------------- Database (D1) ----------------

async function upsertUser(env, from) {
  if (!env.DB || !from?.id) return null;
  try {
    const existing = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(from.id).first();
    if (!existing) {
      const lang = normalizeLang(from.language_code) || "fa";
      await env.DB.prepare(
        `INSERT INTO users (id, username, first_name, last_name, language_code)
         VALUES (?, ?, ?, ?, ?)`
      )
        .bind(from.id, from.username || "", from.first_name || "", from.last_name || "", lang)
        .run();
    } else {
      await env.DB.prepare(
        `UPDATE users SET username = ?, first_name = ?, last_name = ?,
         is_blocked = 0, updated_at = CURRENT_TIMESTAMP, last_seen_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
        .bind(from.username || "", from.first_name || "", from.last_name || "", from.id)
        .run();
    }
    return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(from.id).first();
  } catch (e) {
    console.error("upsertUser failed", e);
    return null;
  }
}

async function getUserLang(env, userId, fallbackFrom) {
  if (env.DB) {
    try {
      const row = await env.DB.prepare("SELECT language_code FROM users WHERE id = ?").bind(userId).first();
      if (row?.language_code) return row.language_code === "en" ? "en" : "fa";
    } catch {}
  }
  return normalizeLang(fallbackFrom?.language_code) || "fa";
}

async function setUserLang(env, userId, lang) {
  if (!env.DB) return;
  try {
    await env.DB.prepare("UPDATE users SET language_code = ? WHERE id = ?").bind(lang, userId).run();
  } catch {}
}

async function listProducts(env, { activeOnly = true, limit = 50, offset = 0 } = {}) {
  if (!env.DB) return [];
  const sql = activeOnly
    ? "SELECT * FROM products WHERE is_active = 1 ORDER BY id DESC LIMIT ? OFFSET ?"
    : "SELECT * FROM products ORDER BY id DESC LIMIT ? OFFSET ?";
  const { results } = await env.DB.prepare(sql).bind(limit, offset).all();
  return results || [];
}

async function countProducts(env) {
  if (!env.DB) return 0;
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM products WHERE is_active = 1").first();
  return row?.c || 0;
}

async function getProduct(env, id) {
  if (!env.DB) return null;
  return env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(id).first();
}

async function createOrder(env, userId, product) {
  const { meta } = await env.DB.prepare(
    "INSERT INTO orders (user_id, product_id, quantity, total_price, status) VALUES (?, ?, 1, ?, 'pending')"
  )
    .bind(userId, product.id, product.price)
    .run();
  return meta?.last_row_id;
}

async function listUserOrders(env, userId, limit = 10) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    `SELECT o.*, p.name_fa, p.name_en FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     WHERE o.user_id = ? ORDER BY o.id DESC LIMIT ?`
  )
    .bind(userId, limit)
    .all();
  return results || [];
}

async function listRecentOrders(env, limit = 10) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    `SELECT o.*, p.name_fa, p.name_en, u.first_name, u.username
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     LEFT JOIN users u ON u.id = o.user_id
     ORDER BY o.id DESC LIMIT ?`
  )
    .bind(limit)
    .all();
  return results || [];
}

async function getStats(env) {
  if (!env.DB) return { users: 0, products: 0, orders: 0, revenue: 0 };
  const [u, p, o] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS c FROM users").first(),
    env.DB.prepare("SELECT COUNT(*) AS c FROM products WHERE is_active = 1").first(),
    env.DB.prepare("SELECT COUNT(*) AS c, COALESCE(SUM(total_price),0) AS s FROM orders").first(),
  ]);
  return { users: u?.c || 0, products: p?.c || 0, orders: o?.c || 0, revenue: o?.s || 0 };
}

async function getAllUserIds(env) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare("SELECT id FROM users WHERE is_blocked = 0").all();
  return (results || []).map((r) => r.id);
}

// user_state for admin multi-step flows
async function setState(env, userId, state, step, data) {
  if (!env.DB) return;
  await env.DB.prepare(
    `INSERT INTO user_state (user_id, state, step, data) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, step = excluded.step,
       data = excluded.data, updated_at = CURRENT_TIMESTAMP`
  )
    .bind(userId, state, step, JSON.stringify(data || {}))
    .run();
}

async function getState(env, userId) {
  if (!env.DB) return null;
  const row = await env.DB.prepare("SELECT * FROM user_state WHERE user_id = ?").bind(userId).first();
  if (!row) return null;
  try { row.data = JSON.parse(row.data || "{}"); } catch { row.data = {}; }
  return row;
}

async function clearState(env, userId) {
  if (!env.DB) return;
  await env.DB.prepare("DELETE FROM user_state WHERE user_id = ?").bind(userId).run();
}

// ---------------- Views ----------------

async function showMainMenu(env, chatId, lang, from, messageId = null) {
  const name = esc(from?.first_name || "");
  const shop = esc(shopName(env, lang));
  const isNew = !messageId; // first /start in this update
  const text =
    t(lang, isNew ? "welcome_back" : "welcome_back", { name, shop }) +
    `\n\n${t(lang, "footer_hint")}`;
  const extra = mainMenuKeyboard(env, lang, from?.id);
  if (messageId) return editMessage(env, chatId, messageId, text, extra);
  return sendMessage(env, chatId, text, extra);
}

async function showShop(env, chatId, lang, page = 0, messageId = null) {
  const total = await countProducts(env);
  const products = await listProducts(env, { limit: PAGE_SIZE, offset: page * PAGE_SIZE });

  if (!products.length && page === 0) {
    const text = t(lang, "shop_title") + "\n\n" + t(lang, "no_products");
    const extra = backKeyboard(lang);
    return messageId ? editMessage(env, chatId, messageId, text, extra) : sendMessage(env, chatId, text, extra);
  }

  const rows = products.map((p) => [
    {
      text: lang === "en" ? `${p.name_en} — ${fmtPrice(p.price)}` : `${p.name_fa} — ${fmtPrice(p.price)}`,
      callback_data: `product:${p.id}`,
    },
  ]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const nav = [];
  if (page > 0) nav.push({ text: "⬅️", callback_data: `shop:page:${page - 1}` });
  nav.push({ text: `${page + 1} / ${totalPages}`, callback_data: "noop" });
  if (page < totalPages - 1) nav.push({ text: "➡️", callback_data: `shop:page:${page + 1}` });
  rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);

  const text = t(lang, "shop_title");
  const extra = kb(rows);
  return messageId ? editMessage(env, chatId, messageId, text, extra) : sendMessage(env, chatId, text, extra);
}

async function showProduct(env, chatId, lang, productId, messageId = null) {
  const p = await getProduct(env, productId);
  if (!p || !p.is_active) {
    const text = t(lang, "product_not_found");
    const extra = kb([
      [{ text: t(lang, "shop"), callback_data: "menu:shop" }],
      [{ text: t(lang, "back"), callback_data: "menu:main" }],
    ]);
    if (messageId) return editMessage(env, chatId, messageId, text, extra);
    return sendMessage(env, chatId, text, extra);
  }

  const name = lang === "en" ? p.name_en : p.name_fa;
  const desc = lang === "en" ? p.description_en : p.description_fa;
  const stockLine = p.stock <= 0 ? t(lang, "out_of_stock") : t(lang, "product_stock", { stock: p.stock });
  const text = `🛍️ <b>${esc(name)}</b>\n\n${esc(desc || "")}\n\n${t(lang, "product_price", { price: fmtPrice(p.price) })}\n${stockLine}`;

  const rows = [];
  if (p.stock > 0) rows.push([{ text: t(lang, "order_now"), callback_data: `order:${p.id}` }]);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:shop" }]);
  const extra = kb(rows);

  if (p.image_url) {
    // Photo message can't be "edited" into text easily — send a new photo if editing from a text message fails.
    if (messageId) {
      try {
        await tg(env, "deleteMessage", { chat_id: chatId, message_id: messageId });
      } catch {}
    }
    return tg(env, "sendPhoto", {
      chat_id: chatId,
      photo: p.image_url,
      caption: text,
      parse_mode: "HTML",
      ...extra,
    });
  }
  return messageId ? editMessage(env, chatId, messageId, text, extra) : sendMessage(env, chatId, text, extra);
}

async function showMyOrders(env, chatId, lang, userId, messageId = null) {
  const orders = await listUserOrders(env, userId);
  let text;
  if (!orders.length) {
    text = t(lang, "no_orders");
  } else {
    const lines = orders.map((o) => {
      const name = lang === "en" ? o.name_en || "—" : o.name_fa || "—";
      const statusKey = `status_${o.status || "pending"}`;
      return `#${o.id} • ${esc(name)}\n💰 ${fmtPrice(o.total_price)} تومان • ${t(lang, statusKey)}`;
    });
    text = `${t(lang, "my_orders_title")}\n\n${lines.join("\n\n")}`;
  }
  const extra = kb([
    [{ text: t(lang, "shop"), callback_data: "menu:shop" }],
    [{ text: t(lang, "back"), callback_data: "menu:main" }],
  ]);
  return messageId ? editMessage(env, chatId, messageId, text, extra) : sendMessage(env, chatId, text, extra);
}

function statusLabel(lang, status) {
  return t(lang, `status_${status || "pending"}`);
}

// ---------------- Admin flows ----------------

const ADD_STEPS = [
  { key: "name_fa", promptKey: "add_product_started" },
  { key: "name_en", promptKey: "step_name_en" },
  { key: "description_fa", promptKey: "step_desc_fa" },
  { key: "description_en", promptKey: "step_desc_en" },
  { key: "price", promptKey: "step_price" },
  { key: "image_url", promptKey: "step_image" },
];

async function handleAdminText(env, chatId, from, text, lang) {
  const stateRow = await getState(env, from.id);
  if (!stateRow) return false;

  if (text.trim() === "/cancel") {
    await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, "cancelled"), adminKeyboard(lang));
    return true;
  }

  if (stateRow.state === "broadcast") {
    await clearState(env, from.id);
    const ids = await getAllUserIds(env);
    let ok = 0, fail = 0;
    for (const id of ids) {
      if (String(id) === String(from.id)) continue;
      const res = await sendMessage(env, id, text).catch(() => null);
      if (res?.ok) ok++; else fail++;
    }
    await sendMessage(env, chatId, t(lang, "broadcast_done", { ok, fail }), adminKeyboard(lang));
    return true;
  }

  if (stateRow.state === "add_product") {
    const step = stateRow.step;
    const data = stateRow.data || {};
    const current = ADD_STEPS[step];
    if (!current) {
      await clearState(env, from.id);
      return true;
    }

    if (current.key === "price") {
      const digits = text.replace(/[,٬\s]/g, "").replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d));
      const price = parseInt(digits, 10);
      if (!Number.isFinite(price) || price < 0) {
        await sendMessage(env, chatId, t(lang, "invalid_price"));
        return true;
      }
      data.price = price;
    } else if (current.key === "image_url" || current.key.startsWith("description")) {
      data[current.key] = text.trim() === "-" ? "" : text.trim();
    } else {
      data[current.key] = text.trim();
    }

    const next = step + 1;
    if (next >= ADD_STEPS.length) {
      // Save product
      await env.DB.prepare(
        `INSERT INTO products (name_fa, name_en, description_fa, description_en, price, image_url, stock, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 9999, 1)`
      )
        .bind(data.name_fa || "", data.name_en || data.name_fa || "", data.description_fa || "", data.description_en || "", data.price || 0, data.image_url || "")
        .run();
      await clearState(env, from.id);
      await sendMessage(
        env,
        chatId,
        t(lang, "product_added", { product: esc(data.name_fa), price: fmtPrice(data.price) }),
        adminKeyboard(lang)
      );
      return true;
    }

    await setState(env, from.id, "add_product", next, data);
    await sendMessage(env, chatId, t(lang, ADD_STEPS[next].promptKey));
    return true;
  }

  return false;
}

// ---------------- Update handlers ----------------

async function handleMessage(env, msg) {
  const from = msg.from;
  const chatId = msg.chat.id;
  if (!from || from.is_bot) return;
  const text = (msg.text || "").trim();

  const userRow = await upsertUser(env, from);
  const lang = userRow?.language_code === "en" ? "en" : await getUserLang(env, from.id, from);
  const admin = isAdmin(from.id, env);

  if (!text) return;

  // Admin multi-step takes priority over normal commands (except /start)
  if (admin && !text.startsWith("/start")) {
    const handled = await handleAdminText(env, chatId, from, text, lang);
    if (handled) return;
  }

  if (text === "/start" || text.startsWith("/start ")) {
    const isNewUser = !userRow?.language_code && !from.language_code;
    // First time: ask language (only if we have no stored preference yet and it's a brand-new row)
    // We stored a default on upsert, so check created vs last_seen equality is unreliable;
    // Simpler UX: if user sends /start with a payload "en"/"fa" use it, else show menu in their lang,
    // and for truly new users (no prior orders/state) show language picker first when /lang not used.
    // Practical approach: show language picker only when the user row was just created in this call
    // and they haven't picked a language via button yet — detected by language_code_source absence.
    // To keep it simple & predictable: new users get picker, returning users get menu.
    const ordersCount = env.DB ? (await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE user_id = ?").bind(from.id).first())?.c : 0;
    const justCreated = userRow && ordersCount === 0 && String(userRow.created_at) === String(userRow.last_seen_at);
    if (justCreated && !text.includes(" ")) {
      await sendMessage(env, chatId, t("fa", "choose_lang") + "\n\n" + t("en", "choose_lang"), langKeyboard());
      return;
    }
    await showMainMenu(env, chatId, lang, from);
    return;
  }

  if (text === "/lang") {
    await sendMessage(env, chatId, t("fa", "choose_lang") + "\n\n" + t("en", "choose_lang"), langKeyboard());
    return;
  }

  if (text === "/id" || text === "/myid") {
    await sendMessage(env, chatId, t(lang, "your_id", { id: from.id }));
    return;
  }

  if (text === "/help") {
    await sendMessage(env, chatId, t(lang, "help_text"), backKeyboard(lang));
    return;
  }

  if (text === "/admin") {
    if (!admin) {
      await sendMessage(env, chatId, t(lang, "admin_only"));
      return;
    }
    await sendMessage(env, chatId, t(lang, "admin_title"), adminKeyboard(lang));
    return;
  }

  if (text === "/cancel") {
    if (admin) await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, "cancelled"), mainMenuKeyboard(env, lang, from.id));
    return;
  }

  // Default: show main menu for any other text
  await showMainMenu(env, chatId, lang, from);
}

async function handleCallback(env, cb) {
  const from = cb.from;
  const chatId = cb.message?.chat?.id;
  const messageId = cb.message?.message_id;
  const data = cb.data || "";
  if (!from || !chatId) return;

  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id }).catch(() => {});

  const userRow = await upsertUser(env, from);
  let lang = userRow?.language_code === "en" ? "en" : await getUserLang(env, from.id, from);
  const admin = isAdmin(from.id, env);

  // Language selection
  if (data.startsWith("lang:")) {
    lang = data.split(":")[1] === "en" ? "en" : "fa";
    await setUserLang(env, from.id, lang);
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: lang === "fa" ? "🇮🇷 فارسی" : "🇬🇧 English" });
    await showMainMenu(env, chatId, lang, from, messageId);
    return;
  }

  if (data === "noop") return;

  if (data === "menu:main") return showMainMenu(env, chatId, lang, from, messageId);
  if (data === "menu:lang") {
    return editMessage(env, chatId, messageId, t("fa", "choose_lang") + "\n\n" + t("en", "choose_lang"), langKeyboard());
  }
  if (data === "menu:shop") return showShop(env, chatId, lang, 0, messageId);
  if (data.startsWith("shop:page:")) {
    const page = parseInt(data.split(":").pop(), 10) || 0;
    return showShop(env, chatId, lang, page, messageId);
  }
  if (data.startsWith("product:")) {
    const id = parseInt(data.split(":")[1], 10);
    return showProduct(env, chatId, lang, id, messageId);
  }
  if (data === "menu:orders") return showMyOrders(env, chatId, lang, from.id, messageId);

  if (data.startsWith("order:")) {
    const id = parseInt(data.split(":")[1], 10);
    const p = await getProduct(env, id);
    if (!p || !p.is_active || p.stock <= 0) {
      return editMessage(env, chatId, messageId, t(lang, "product_not_found"), backKeyboard(lang, "menu:shop"));
    }
    const name = lang === "en" ? p.name_en : p.name_fa;
    const text = `${t(lang, "confirm_order")}؟\n\n🛍️ <b>${esc(name)}</b>\n💰 ${fmtPrice(p.price)} تومان`;
    return editMessage(env, chatId, messageId, text, kb([
      [{ text: t(lang, "confirm_order"), callback_data: `confirm_order:${p.id}` }],
      [{ text: t(lang, "cancel"), callback_data: `product:${p.id}` }],
    ]));
  }

  if (data.startsWith("confirm_order:")) {
    const id = parseInt(data.split(":")[1], 10);
    const p = await getProduct(env, id);
    if (!p) return editMessage(env, chatId, messageId, t(lang, "order_failed"), backKeyboard(lang));
    try {
      const orderId = await createOrder(env, from.id, p);
      const name = lang === "en" ? p.name_en : p.name_fa;
      await editMessage(
        env, chatId, messageId,
        t(lang, "order_created", { id: orderId, product: esc(name), price: fmtPrice(p.price) }),
        kb([[{ text: t(lang, "my_orders"), callback_data: "menu:orders" }], [{ text: t(lang, "back"), callback_data: "menu:main" }]])
      );
      // Notify admin(s)
      const adminIds = [env.ADMIN_ID, env.ADMIN_IDS].filter(Boolean).join(",").split(",").map((s) => s.trim()).filter(Boolean);
      for (const aid of adminIds) {
        await sendMessage(env, aid, t(lang, "new_order_admin", {
          id: orderId, name: esc(from.first_name || ""), user_id: from.id,
          product: esc(name), price: fmtPrice(p.price),
        }), kb([[{ text: t(lang, "admin_orders"), callback_data: "admin:orders" }]])).catch(() => {});
      }
    } catch (e) {
      console.error("createOrder failed", e);
      await editMessage(env, chatId, messageId, t(lang, "order_failed"), backKeyboard(lang));
    }
    return;
  }

  if (data === "menu:about") {
    const text = t(lang, "about_text", { shop: esc(shopName(env, lang)), support: esc(supportText(env)) });
    return editMessage(env, chatId, messageId, text, backKeyboard(lang));
  }
  if (data === "menu:help") {
    return editMessage(env, chatId, messageId, t(lang, "help_text"), backKeyboard(lang));
  }
  if (data === "menu:support") {
    const text = t(lang, "support_text", { support: esc(supportText(env)) });
    const rows = [];
    if (env.SUPPORT_USERNAME) {
      rows.push([{ text: t(lang, "contact_admin"), url: `https://t.me/${String(env.SUPPORT_USERNAME).replace(/^@/, "")}` }]);
    }
    rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);
    return editMessage(env, chatId, messageId, text, kb(rows));
  }

  // ----- Admin -----
  if (data === "menu:admin" || data.startsWith("admin:")) {
    if (!admin) {
      return editMessage(env, chatId, messageId, t(lang, "admin_only"), backKeyboard(lang));
    }
    if (data === "menu:admin") {
      return editMessage(env, chatId, messageId, t(lang, "admin_title"), adminKeyboard(lang));
    }
    if (data === "admin:stats") {
      const s = await getStats(env);
      const text = t(lang, "stats_text", { users: s.users, products: s.products, orders: s.orders, revenue: fmtPrice(s.revenue) });
      return editMessage(env, chatId, messageId, text, kb([[{ text: t(lang, "back"), callback_data: "menu:admin" }]]));
    }
    if (data === "admin:add") {
      await setState(env, from.id, "add_product", 0, {});
      return editMessage(env, chatId, messageId, t(lang, "add_product_started"), kb([[{ text: t(lang, "cancel"), callback_data: "admin:cancel_state" }]]));
    }
    if (data === "admin:products") {
      const products = await listProducts(env, { activeOnly: true, limit: 20 });
      if (!products.length) {
        return editMessage(env, chatId, messageId, t(lang, "no_admin_products"), kb([[{ text: t(lang, "back"), callback_data: "menu:admin" }]]));
      }
      const rows = products.map((p) => [{
        text: `${lang === "en" ? p.name_en : p.name_fa} — ${fmtPrice(p.price)} ✖️`,
        callback_data: `admin:del:${p.id}`,
      }]);
      rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
      return editMessage(env, chatId, messageId, t(lang, "manage_products_title"), kb(rows));
    }
    if (data.startsWith("admin:del:")) {
      const id = parseInt(data.split(":").pop(), 10);
      await env.DB.prepare("UPDATE products SET is_active = 0 WHERE id = ?").bind(id).run();
      return editMessage(env, chatId, messageId, t(lang, "product_deactivated", { id }), kb([[{ text: t(lang, "back"), callback_data: "menu:admin" }]]));
    }
    if (data === "admin:orders") {
      const orders = await listRecentOrders(env, 10);
      if (!orders.length) {
        return editMessage(env, chatId, messageId, t(lang, "no_orders"), kb([[{ text: t(lang, "back"), callback_data: "menu:admin" }]]));
      }
      const lines = orders.map((o) => {
        const name = lang === "en" ? o.name_en || "—" : o.name_fa || "—";
        return `#${o.id} • ${esc(name)}\n👤 ${esc(o.first_name || "")} (${o.user_id}) • ${fmtPrice(o.total_price)} • ${statusLabel(lang, o.status)}`;
      });
      return editMessage(env, chatId, messageId, `${t(lang, "recent_orders_title")}\n\n${lines.join("\n\n")}`, kb([[{ text: t(lang, "back"), callback_data: "menu:admin" }]]));
    }
    if (data === "admin:broadcast") {
      await setState(env, from.id, "broadcast", 0, {});
      return editMessage(env, chatId, messageId, t(lang, "broadcast_prompt"), kb([[{ text: t(lang, "cancel"), callback_data: "admin:cancel_state" }]]));
    }
    if (data === "admin:cancel_state") {
      await clearState(env, from.id);
      return editMessage(env, chatId, messageId, t(lang, "cancelled"), adminKeyboard(lang));
    }
  }

  return editMessage(env, chatId, messageId, t(lang, "unknown_action"), backKeyboard(lang));
}

// ---------------- Worker entry ----------------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Health / home page
    if (url.pathname === "/" && request.method === "GET") {
      const hasToken = !!env.BOT_TOKEN;
      const hasDb = !!env.DB;
      return new Response(
        `✅ Telegram Shop Bot is running!\n\nBOT_TOKEN: ${hasToken ? "set ✔️" : "NOT set ❌"}\nD1 Database: ${hasDb ? "connected ✔️" : "NOT bound ❌"}\n\nWebhook: POST ${url.origin}/webhook\nSetup: GET ${url.origin}/set-webhook?secret=YOUR_WEBHOOK_SECRET`,
        { headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true, token: !!env.BOT_TOKEN, db: !!env.DB });
    }

    // One-click webhook setup (protected by WEBHOOK_SECRET)
    if (url.pathname === "/set-webhook") {
      const secret = url.searchParams.get("secret") || "";
      if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized. Set WEBHOOK_SECRET secret first, then open /set-webhook?secret=...", { status: 401 });
      }
      if (!env.BOT_TOKEN) return new Response("BOT_TOKEN is not set", { status: 500 });
      const webhookUrl = `${url.origin}/webhook`;
      const result = await tg(env, "setWebhook", {
        url: webhookUrl,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: false,
      });
      const info = await tg(env, "getWebhookInfo", {});
      return Response.json({ setWebhook: result, info }, { headers: { "content-type": "application/json" } });
    }

    // Telegram webhook
    if (url.pathname === "/webhook") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

      // Verify Telegram secret token header
      if (env.WEBHOOK_SECRET) {
        const header = request.headers.get("x-telegram-bot-api-secret-token");
        if (header !== env.WEBHOOK_SECRET) {
          return new Response("Unauthorized", { status: 401 });
        }
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      // Respond quickly, process in background
      ctx.waitUntil(
        (async () => {
          try {
            if (update.message) await handleMessage(env, update.message);
            else if (update.callback_query) await handleCallback(env, update.callback_query);
          } catch (e) {
            console.error("Update handling failed", e);
          }
        })()
      );
      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  },
};
