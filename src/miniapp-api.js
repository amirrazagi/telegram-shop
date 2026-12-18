import {
  approveOrder,
  awardReferralCommission,
  countReferrals,
  createTopupRequest,
  ensureSchema,
  getFullStats,
  getUser,
  getUserProfileStats,
  listCategories,
  listProducts,
  listReferrals,
  listTopupRequests,
  listUserOrders,
  listUserTopups,
  listWalletTransactions,
  listTestimonials,
  listVpnServers,
  loadSettings,
  loadVpnPricing,
  placeOrder,
  placeVpnOrder,
  resolveLang,
  reviewTopupRequest,
  setUserLang,
  upsertUser,
} from "./db.js";
import { currencyLabel } from "./settings-schema.js";
import { getBotUsername, notifyUser, notifyUserPhoto } from "./telegram.js";
import { esc, fmtPrice, getAdminIds, isAdmin, userLink } from "./utils.js";

const MAX_INIT_DATA_AGE_SECONDS = 60 * 60 * 24;
const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyTelegramWebAppData(initData, botToken, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!initData || !botToken || typeof initData !== "string" || initData.length > 8192) return null;
  let params;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return null;
  }
  const allKeys = [...params.keys()];
  if (new Set(allKeys).size !== allKeys.length) return null;
  const providedHash = (params.get("hash") || "").toLowerCase();
  const authDate = Number(params.get("auth_date"));
  const rawUser = params.get("user");
  if (!/^[a-f0-9]{64}$/.test(providedHash) || !Number.isSafeInteger(authDate) || !rawUser) return null;
  if (authDate > nowSeconds + 60 || nowSeconds - authDate > MAX_INIT_DATA_AGE_SECONDS) return null;

  const entries = [...params.entries()].filter(([key]) => key !== "hash" && key !== "signature").sort(([a], [b]) => a.localeCompare(b));
  const checkString = entries.map(([key, value]) => `${key}=${value}`).join("\n");
  const encoder = new TextEncoder();
  try {
    const secretKey = await crypto.subtle.importKey(
      "raw",
      encoder.encode("WebAppData"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const secret = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(botToken));
    const dataKey = await crypto.subtle.importKey(
      "raw",
      secret,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const calculated = bytesToHex(await crypto.subtle.sign("HMAC", dataKey, encoder.encode(checkString)));
    if (!constantTimeEqual(calculated, providedHash)) return null;
    const user = JSON.parse(rawUser);
    if (!Number.isSafeInteger(Number(user?.id)) || Number(user.id) <= 0 || user.is_bot) return null;
    return { ...user, id: Number(user.id) };
  } catch {
    return null;
  }
}

function json(data, status = 200, origin = "") {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store, private",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  if (origin) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function parseAdminIds(env) {
  return getAdminIds(env).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
}

function orderTitle(order, lang) {
  return lang === "en" ? order.name_en || order.name_fa || "Order" : order.name_fa || order.name_en || "سفارش";
}

function formatOrderCaption(order, lang, settings) {
  const cur = esc(currencyLabel(settings, lang));
  const duration = Number(order.vpn_months) > 0
    ? (lang === "en" ? `\n🗓 ${order.vpn_months} month(s) • ${order.vpn_users} user(s)` : `\n🗓 ${order.vpn_months} ماه • ${order.vpn_users} کاربر`)
    : Number(order.vpn_gb) > 0
      ? `\n🌐 ${order.vpn_gb} GB • ${order.duration_days}d`
      : Number(order.duration_days) > 0 ? `\n🗓 ${order.duration_days}d` : "";
  return lang === "en"
    ? `📥 <b>Mini App receipt · Order #${order.id}</b>\n👤 ${userLink(order.user_id, order.first_name, order.username)} (<code>${order.user_id}</code>)\n📦 ${esc(orderTitle(order, lang))}${duration}\n💰 <b>${fmtPrice(order.total_price)} ${cur}</b>${order.receipt_text ? `\n🧾 <code>${esc(String(order.receipt_text).slice(0, 200))}</code>` : ""}`
    : `📥 <b>رسید مینی‌اپ · سفارش #${order.id}</b>\n👤 ${userLink(order.user_id, order.first_name, order.username)} (<code>${order.user_id}</code>)\n📦 ${esc(orderTitle(order, lang))}${duration}\n💰 <b>${fmtPrice(order.total_price)} ${cur}</b>${order.receipt_text ? `\n🧾 <code>${esc(String(order.receipt_text).slice(0, 200))}</code>` : ""}`;
}

function orderReviewMarkup(orderId, lang) {
  return { inline_keyboard: [
    [{ text: lang === "en" ? "✅ Approve & deliver" : "✅ تأیید و ارسال", callback_data: `adm:opayd:${orderId}` }],
    [
      { text: lang === "en" ? "✅ Approve" : "✅ تأیید", callback_data: `adm:opay:${orderId}` },
      { text: lang === "en" ? "❌ Cancel" : "❌ لغو", callback_data: `adm:ocan:${orderId}` },
    ],
    [{ text: lang === "en" ? `Order #${orderId}` : `مشاهده سفارش #${orderId}`, callback_data: `adm:o:${orderId}` }],
  ] };
}

async function telegramSendPhoto(env, adminId, file, caption, markup = null) {
  if (!env.BOT_TOKEN || !file) return null;
  const form = new FormData();
  form.set("chat_id", String(adminId));
  form.set("photo", file, file.name || "receipt.jpg");
  form.set("caption", caption);
  form.set("parse_mode", "HTML");
  if (markup) form.set("reply_markup", JSON.stringify(markup));
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form });
    const result = await response.json();
    if (!result?.ok) return null;
    const photos = result.result?.photo || [];
    return { fileId: photos.at(-1)?.file_id || "", messageId: result.result?.message_id };
  } catch (error) {
    console.error("Mini App sendPhoto failed", error);
    return null;
  }
}

async function notifyAdminsMessage(env, adminId, text, replyMarkup) {
  if (!env.BOT_TOKEN) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: adminId, text, parse_mode: "HTML", reply_markup: replyMarkup }),
    });
    const result = await response.json();
    return Boolean(result?.ok);
  } catch {
    return false;
  }
}

async function forwardOrderToAdmins(env, order, settings, file = null) {
  const admins = parseAdminIds(env);
  let fileId = "";
  for (const adminId of admins) {
    const lang = await (async () => {
      const row = await env.DB.prepare("SELECT language_code FROM users WHERE id = ?").bind(adminId).first();
      return row?.language_code === "en" ? "en" : "fa";
    })();
    const paid = order.status === "paid";
    const caption = paid
      ? (lang === "en" ? `🛍️ <b>Wallet order #${order.id}</b>\n👤 ${userLink(order.user_id, order.first_name, order.username)}\n📦 ${esc(orderTitle(order, lang))}\n💰 <b>${fmtPrice(order.total_price)} ${esc(currencyLabel(settings, lang))}</b>` : `🛍️ <b>سفارش کیف پول #${order.id}</b>\n👤 ${userLink(order.user_id, order.first_name, order.username)}\n📦 ${esc(orderTitle(order, lang))}\n💰 <b>${fmtPrice(order.total_price)} ${esc(currencyLabel(settings, lang))}</b>`)
      : formatOrderCaption(order, lang, settings);
    const markup = paid
      ? { inline_keyboard: [
          [{ text: lang === "en" ? "📤 Deliver order" : "📤 ارسال سفارش", callback_data: `adm:odel:${order.id}` }],
          [{ text: lang === "en" ? `Order #${order.id}` : `مشاهده سفارش #${order.id}`, callback_data: `adm:o:${order.id}` }],
        ] }
      : orderReviewMarkup(order.id, lang);
    let delivered = false;
    if (file) {
      const sent = await telegramSendPhoto(env, adminId, file, caption, markup);
      if (sent?.fileId) {
        fileId ||= sent.fileId;
        delivered = true;
      }
    } else if (order.receipt_file_id) {
      const sent = await notifyUserPhoto(env, adminId, order.receipt_file_id, caption, { reply_markup: markup });
      delivered = Boolean(sent?.ok);
    } else {
      delivered = await notifyAdminsMessage(env, adminId, caption, markup);
    }
    if (!delivered && !file && order.receipt_text) await notifyUser(env, adminId, caption, { reply_markup: markup });
  }
  if (fileId) {
    await env.DB.prepare("UPDATE orders SET receipt_file_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?")
      .bind(fileId, order.id, order.user_id).run();
  }
  return fileId;
}

async function forwardTopupToAdmins(env, req, settings, file = null) {
  const admins = parseAdminIds(env);
  let fileId = "";
  for (const adminId of admins) {
    const row = await env.DB.prepare("SELECT language_code FROM users WHERE id = ?").bind(adminId).first();
    const lang = row?.language_code === "en" ? "en" : "fa";
    const caption = lang === "en"
      ? `📥 <b>Mini App top-up #${req.id}</b>\n👤 <code>${req.user_id}</code>\n💰 <b>${fmtPrice(req.amount)} ${esc(currencyLabel(settings, lang))}</b>${req.receipt_text ? `\n🧾 <code>${esc(String(req.receipt_text).slice(0, 200))}</code>` : ""}`
      : `📥 <b>درخواست شارژ مینی‌اپ #${req.id}</b>\n👤 <code>${req.user_id}</code>\n💰 <b>${fmtPrice(req.amount)} ${esc(currencyLabel(settings, lang))}</b>${req.receipt_text ? `\n🧾 <code>${esc(String(req.receipt_text).slice(0, 200))}</code>` : ""}`;
    const markup = { inline_keyboard: [
      [{ text: lang === "en" ? "✅ Approve" : "✅ تأیید", callback_data: `adm:tapp:${req.id}` }, { text: lang === "en" ? "❌ Reject" : "❌ رد", callback_data: `adm:trej:${req.id}` }],
      [{ text: lang === "en" ? "View request" : "مشاهده درخواست", callback_data: `adm:t:${req.id}` }],
    ] };
    if (file) {
      const sent = await telegramSendPhoto(env, adminId, file, caption, markup);
      fileId ||= sent?.fileId || "";
    } else {
      await notifyAdminsMessage(env, adminId, caption, markup);
    }
  }
  if (fileId) {
    await env.DB.prepare("UPDATE topup_requests SET receipt_file_id = ? WHERE id = ? AND user_id = ?")
      .bind(fileId, req.id, req.user_id).run();
  }
}

function safeSettings(settings) {
  return {
    shopNameFa: settings.shop_name_fa || "",
    shopNameEn: settings.shop_name_en || "",
    currencyFa: currencyLabel(settings, "fa"),
    currencyEn: currencyLabel(settings, "en"),
    walletEnabled: settings.wallet_enabled === "1",
    manualEnabled: settings.manual_order_enabled === "1",
    vpnEnabled: settings.vpn_enabled !== "0",
    referralEnabled: settings.referral_enabled === "1",
    referralBonus: Number(settings.referral_bonus) || 0,
    cardNumber: settings.payment_card || "",
    cardHolder: settings.payment_card_holder || "",
    supportUsername: settings.support_username || "",
    supportFa: settings.support_fa || "",
    supportEn: settings.support_en || "",
    aboutFa: settings.about_fa || "",
    aboutEn: settings.about_en || "",
    helpFa: settings.help_fa || "",
    helpEn: settings.help_en || "",
    testimonialsEnabled: true,
    minTopup: Number(settings.min_topup) || 10000,
  };
}

async function ensureMiniAppUser(env, tgUser) {
  let user = await getUser(env, tgUser.id);
  if (!user) {
    user = await upsertUser(env, tgUser);
    if (user) await setUserLang(env, tgUser.id, user.language_code === "en" ? "en" : "fa");
  } else {
    const username = String(tgUser.username || "").replace(/^@/, "").slice(0, 64);
    await env.DB.prepare("UPDATE users SET username = ?, first_name = ?, last_name = ?, is_blocked = 0, last_seen_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(username, String(tgUser.first_name || "").slice(0, 128), String(tgUser.last_name || "").slice(0, 128), tgUser.id).run();
    user = await getUser(env, tgUser.id);
  }
  return user;
}

async function bootstrap(env, user, settings, lang) {
  const [categories, products, volumeServers, unlimitedServers, pricing, orders, topups, transactions, referrals, profile, allReferralCount, testimonials] = await Promise.all([
    listCategories(env, { activeOnly: true, limit: 1000 }),
    listProducts(env, { activeOnly: true, limit: 1000 }),
    listVpnServers(env, { activeOnly: true, limit: 1000 }),
    env.DB.prepare("SELECT * FROM vpn_servers WHERE is_active = 1 AND server_type = 'unlimited' ORDER BY sort_order, id").all().then((r) => r.results || []),
    loadVpnPricing(env),
    listUserOrders(env, user.id, { limit: 30 }),
    listUserTopups(env, user.id, { limit: 30 }),
    listWalletTransactions(env, user.id, { limit: 30 }),
    listReferrals(env, user.id, { limit: 30 }),
    getUserProfileStats(env, user.id),
    countReferrals(env, user.id),
    listTestimonials(env, { limit: 20 }),
  ]);
  const referralUsername = String(await getBotUsername(env, settings) || "").replace(/^@/, "");
  const referralLink = settings.referral_enabled === "1" && referralUsername ? `https://t.me/${referralUsername}?start=ref_${user.id}` : "";
  let admin = false;
  if (isAdmin(user.id, env)) {
    const [pendingOrders, pendingTopups, stats] = await Promise.all([
      env.DB.prepare(`SELECT o.*, CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_fa, 'VPN') ELSE p.name_fa END AS name_fa, CASE WHEN o.vpn_server_id IS NOT NULL THEN COALESCE(vs.flag || ' ', '🔐 ') || COALESCE(vs.name_en, vs.name_fa, 'VPN') ELSE p.name_en END AS name_en, u.first_name, u.username FROM orders o LEFT JOIN products p ON p.id = o.product_id LEFT JOIN vpn_servers vs ON vs.id = o.vpn_server_id LEFT JOIN users u ON u.id = o.user_id WHERE o.status = 'pending' AND o.is_archived = 0 ORDER BY o.id DESC LIMIT 30`).all(),
      listTopupRequests(env, { status: "pending", limit: 30 }),
      getFullStats(env),
    ]);
    admin = {
      pendingOrders: pendingOrders.results || [],
      pendingTopups,
      stats,
    };
  }
  return {
    user: {
      id: user.id,
      firstName: user.first_name,
      username: user.username,
      language: lang,
      walletBalance: Number(user.wallet_balance || 0),
      isAdmin: Boolean(admin),
      referralCount: Number(allReferralCount || 0),
      referralEarned: Number(profile?.refEarned || 0),
      totalSpent: Number(profile?.totalSpent || 0),
      referralLink,
    },
    settings: safeSettings(settings),
    categories,
    products,
    vpnServers: [...volumeServers, ...unlimitedServers],
    vpnPricing: pricing,
    orders,
    topups,
    transactions,
    referrals,
    testimonials,
    admin,
  };
}

async function readPayload(request) {
  const contentType = request.headers.get("content-type") || "";
  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    const payload = Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === "string"));
    const receipt = form.get("receipt");
    return { payload, receipt: receipt instanceof File && receipt.size ? receipt : null };
  }
  const body = await request.json().catch(() => null);
  return { payload: body && typeof body === "object" ? body : {}, receipt: null };
}

function appError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function createMiniAppOrder(env, settings, user, payload, file, lang) {
  const kind = payload.kind === "vpn" ? "vpn" : "shop";
  const method = payload.paymentMethod === "wallet" ? "wallet" : "manual";
  let result;
  if (method === "wallet" && settings.wallet_enabled !== "1") throw appError("Wallet is disabled", 403);
  if (method === "manual") {
    if (settings.manual_order_enabled !== "1") throw appError("Manual payment is disabled", 403);
    if (!String(payload.receiptText || "").trim() && !file) throw appError("Submit a receipt photo or tracking code", 400);
    if (!parseAdminIds(env).length) throw appError("Admin recipients are not configured", 503);
  }
  if (file && (file.size > MAX_RECEIPT_BYTES || !String(file.type || "").startsWith("image/"))) {
    throw appError("Receipt photo must be an image smaller than 8 MB", 413);
  }
  const receiptText = String(payload.receiptText || "").trim().slice(0, 1000);
  const requestId = String(payload.requestId || "");
  if (!/^[a-zA-Z0-9_-]{12,80}$/.test(requestId)) throw appError("Invalid purchase request", 400);
  const nonce = `miniapp_${user.id}_${requestId}`;
  const expectedTotalPrice = Number(payload.expectedTotalPrice);
  if (!Number.isSafeInteger(expectedTotalPrice) || expectedTotalPrice < 0) throw appError("Invalid purchase amount", 400);
  if (kind === "vpn") {
    if (!settings.vpn_enabled || settings.vpn_enabled === "0") throw appError("VPN is disabled", 403);
    const serverId = Number(payload.serverId);
    const server = await env.DB.prepare("SELECT server_type, is_active FROM vpn_servers WHERE id = ?").bind(serverId).first();
    if (!server || Number(server.is_active) !== 1) throw appError("VPN plan is unavailable", 404);
    result = await placeVpnOrder(env, {
      userId: user.id,
      serverId,
      gb: Number(payload.gb) || 0,
      days: Number(payload.days) || 0,
      months: Number(payload.months) || 0,
      users: Number(payload.users) || 0,
      paymentMethod: method,
      nonce,
      expectedTotalPrice,
      receiptText,
    });
  } else {
    const productId = Number(payload.productId);
    const quantity = Number(payload.quantity) || 1;
    result = await placeOrder(env, {
      userId: user.id,
      productId,
      quantity,
      paymentMethod: method,
      nonce,
      expectedTotalPrice,
      receiptText,
    });
  }
  if (!result?.ok && result?.reason === "duplicate" && result.orderId) {
    const existing = await env.DB.prepare("SELECT status, total_price FROM orders WHERE id = ? AND user_id = ? AND nonce = ?")
      .bind(result.orderId, user.id, nonce).first();
    if (existing) return { orderId: result.orderId, status: existing.status, totalPrice: existing.total_price, idempotent: true };
  }
  if (!result?.ok) {
    const status = result?.reason === "insufficient_balance" ? 402
      : result?.reason === "out_of_stock" ? 409
        : result?.reason === "duplicate" ? 409 : 400;
    throw appError(result?.reason || "Order could not be placed", status);
  }
  let order = await env.DB.prepare(
    `SELECT o.*, p.name_fa, p.name_en, u.first_name, u.username
     FROM orders o LEFT JOIN products p ON p.id = o.product_id LEFT JOIN users u ON u.id = o.user_id WHERE o.id = ?`
  ).bind(result.orderId).first();
  if (kind === "vpn") {
    const vpnRow = await env.DB.prepare("SELECT name_fa, name_en, flag FROM vpn_servers WHERE id = ?").bind(Number(payload.serverId)).first();
    if (vpnRow) {
      order.name_fa = `${vpnRow.flag || "🔐"} ${vpnRow.name_fa || "VPN"}`;
      order.name_en = `${vpnRow.flag || "🔐"} ${vpnRow.name_en || vpnRow.name_fa || "VPN"}`;
    }
  }
  await forwardOrderToAdmins(env, order, settings, file);
  if (method === "wallet" && order.status === "paid") await awardReferralCommission(env, settings, order.id);
  return { orderId: result.orderId, status: result.status, totalPrice: result.totalPrice, balance: result.balanceAfter };
}

async function createMiniAppTopup(env, settings, user, payload, file, lang) {
  if (settings.wallet_enabled !== "1") throw appError("Wallet is disabled", 403);
  if (settings.manual_order_enabled !== "1") throw appError("Manual payment is disabled", 403);
  const amount = Number(payload.amount);
  const min = Number(settings.min_topup) || 10000;
  if (!Number.isSafeInteger(amount) || amount < min || amount > 1000000000) throw appError(`Minimum top-up is ${fmtPrice(min)}`, 400);
  const receiptText = String(payload.receiptText || "").trim().slice(0, 1000);
  if (!receiptText && !file) throw appError("Submit a receipt photo or tracking code", 400);
  if (file && (file.size > MAX_RECEIPT_BYTES || !String(file.type || "").startsWith("image/"))) {
    throw appError("Receipt photo must be an image smaller than 8 MB", 413);
  }
  if (!parseAdminIds(env).length) throw appError("Admin recipients are not configured", 503);
  const requestId = await createTopupRequest(env, { userId: user.id, amount, receiptText });
  const req = { id: requestId, user_id: user.id, amount, receipt_text: receiptText };
  await forwardTopupToAdmins(env, req, settings, file);
  return { requestId, status: "pending" };
}

export async function handleMiniAppApiRequest(request, env) {
  const url = new URL(request.url);
  const origin = request.headers.get("origin") || "";
  if (origin && origin !== url.origin) return json({ error: "Forbidden origin" }, 403);
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, x-telegram-init-data",
      "access-control-max-age": "600",
    } });
  }
  const initData = request.headers.get("x-telegram-init-data") || "";
  const tgUser = await verifyTelegramWebAppData(initData, env.BOT_TOKEN);
  if (!tgUser) return json({ error: "Open this Mini App from Telegram to continue" }, 401, origin);
  if (!env.DB) return json({ error: "Database unavailable" }, 503, origin);
  try {
    await ensureSchema(env);
    const [user, settings] = await Promise.all([ensureMiniAppUser(env, tgUser), loadSettings(env)]);
    if (!user) throw appError("User unavailable", 500);
    if (user.is_banned && !isAdmin(user.id, env)) throw appError("Account is restricted", 403);
    if (settings.maintenance_mode === "1" && !isAdmin(user.id, env)) throw appError("Store is under maintenance", 503);
    const lang = resolveLang(user, tgUser);

    if (url.pathname === "/api/miniapp/photo" && request.method === "GET") {
      const fileId = url.searchParams.get("file_id") || "";
      if (!fileId || fileId.length > 256 || !env.BOT_TOKEN) throw appError("Receipt image unavailable", 404);
      const ownReceipt = await env.DB.prepare(`SELECT 1 AS found FROM orders WHERE user_id = ? AND receipt_file_id = ?
        UNION ALL SELECT 1 FROM topup_requests WHERE user_id = ? AND receipt_file_id = ?
        UNION ALL SELECT 1 FROM testimonials WHERE photo_file_id = ? LIMIT 1`)
        .bind(user.id, fileId, user.id, fileId, fileId).first();
      if (!ownReceipt && !isAdmin(user.id, env)) throw appError("Receipt image unavailable", 404);
      const fileInfoResponse = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`);
      const fileInfo = await fileInfoResponse.json();
      const filePath = fileInfo?.result?.file_path;
      if (!fileInfo?.ok || !filePath) throw appError("Receipt image unavailable", 404);
      const imageResponse = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${filePath}`);
      if (!imageResponse.ok) throw appError("Receipt image unavailable", 404);
      return new Response(imageResponse.body, { headers: {
        "content-type": imageResponse.headers.get("content-type") || "image/jpeg",
        "cache-control": "private, max-age=60",
        "x-content-type-options": "nosniff",
      } });
    }
    if (url.pathname === "/api/miniapp/bootstrap" && request.method === "GET") {
      return json(await bootstrap(env, user, settings, lang), 200, origin);
    }
    if (url.pathname === "/api/miniapp/language" && request.method === "POST") {
      const { payload } = await readPayload(request);
      const next = payload.language === "en" ? "en" : "fa";
      await setUserLang(env, user.id, next);
      return json({ ok: true, language: next }, 200, origin);
    }
    if (url.pathname === "/api/miniapp/order" && request.method === "POST") {
      const { payload, receipt } = await readPayload(request);
      return json(await createMiniAppOrder(env, settings, user, payload, receipt, lang), 201, origin);
    }
    if (url.pathname === "/api/miniapp/topup" && request.method === "POST") {
      const { payload, receipt } = await readPayload(request);
      return json(await createMiniAppTopup(env, settings, user, payload, receipt, lang), 201, origin);
    }
    if (url.pathname === "/api/miniapp/admin/review" && request.method === "POST") {
      if (!isAdmin(user.id, env)) throw appError("Admin access required", 403);
      const { payload } = await readPayload(request);
      const id = Number(payload.id);
      if (!Number.isSafeInteger(id) || id < 1 || !["order", "topup"].includes(payload.kind) || !["approve", "reject"].includes(payload.action)) {
        throw appError("Invalid review action", 400);
      }
      if (payload.kind === "order") {
        const result = payload.action === "approve" ? await approveOrder(env, id) : await (await import("./db.js")).cancelOrder(env, id);
        if (!result.ok) throw appError("This order is no longer pending", 409);
        if (payload.action === "approve") {
          const settingsForNotice = await loadSettings(env);
          const userLang = result.order.language_code === "en" ? "en" : "fa";
          await notifyUser(env, result.order.user_id, userLang === "en" ? `✅ Order #${id} approved.` : `✅ سفارش #${id} تأیید شد.`);
          await awardReferralCommission(env, settingsForNotice, id);
        }
      } else {
        const result = await reviewTopupRequest(env, id, user.id, payload.action === "approve");
        if (!result.ok) throw appError("This top-up was already reviewed", 409);
        const lang2 = result.userLang === "en" ? "en" : "fa";
        await notifyUser(env, result.request.user_id, lang2 === "en" ? `Top-up #${id} ${payload.action === "approve" ? "approved" : "rejected"}.` : `درخواست شارژ #${id} ${payload.action === "approve" ? "تأیید شد" : "رد شد"}.`);
      }
      return json({ ok: true }, 200, origin);
    }
    return json({ error: "Not found" }, 404, origin);
  } catch (error) {
    const status = Number(error?.status) || 500;
    console.error("Mini App API error", error);
    return json({ error: status < 500 ? String(error.message || "Request failed") : "Request failed" }, status, origin);
  }
}
