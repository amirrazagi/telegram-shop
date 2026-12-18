// ============================================================
// Telegram Shop Bot v2 — Cloudflare Workers (Free) + D1
// Bilingual FA/EN | Shop + Profile + Referrals + Wallet + Full Admin Panel
// Webhook: POST /webhook (requires WEBHOOK_SECRET header, fail-closed)
// Setup:   POST /set-webhook with header `x-setup-secret` (or scripts/set-webhook.sh)
// ============================================================

import { t } from "./i18n.js";
import {
  MAX_ORDER_QTY,
  clearState,
  ensureSchema,
  loadSettings,
  registerReferral,
  resolveLang,
  setUserLang,
  upsertUser,
} from "./db.js";
import { backKeyboard, kb, langKeyboard, mainMenuKeyboard } from "./keyboards.js";
import { createCallbackAnswerer, renderView, sendMessage, setMiniAppMenuButton, tg } from "./telegram.js";
import {
  esc,
  isAdmin,
  parseCommand,
  parsePage,
  parsePositiveId,
  parseStrictInt,
  timingSafeEqual,
} from "./utils.js";
import {
  handleConfirmOrder,
  handleUserStateMessage,
  sendReferralJoinedNotification,
  showAbout,
  showHelp,
  showMainMenu,
  showMaintenanceNotice,
  showMyOrders,
  showOrderConfirm,
  showProduct,
  showProfile,
  showReferralList,
  showReferralPage,
  showShop,
  showShopAllProducts,
  showShopCategory,
  showTestimonials,
  showSupport,
  showTopupAmounts,
  showUserTopups,
  showWallet,
  showWalletTransactions,
  startCustomTopupAmount,
  startTopupReceiptStep,
  startOrderReceipt,
} from "./views.js";
import { handleAdminCallback, handleAdminStateMessage, showAdminPanel } from "./admin.js";
import { handleVpnUserCallback, handleVpnUserStateMessage, showVpnHome } from "./vpn.js";
import { handleMiniAppApiRequest } from "./miniapp-api.js";

/**
 * Map legacy v1 callback_data strings so buttons on older messages already
 * in users' Telegram chats continue to work seamlessly after upgrading to v2.
 */
function normalizeLegacyCallback(data) {
  if (data.startsWith("shop:page:")) return `shop:p:${data.slice("shop:page:".length)}`;
  if (data.startsWith("product:")) return `prod:${data.slice("product:".length)}`;
  if (data.startsWith("order:")) return `ord:${data.slice("order:".length)}:1`;
  if (data.startsWith("confirm_order:")) return `ord:${data.slice("confirm_order:".length)}:1`;
  if (data === "admin:stats") return "adm:stats";
  if (data === "admin:add") return "adm:add";
  if (data === "admin:products") return "adm:prods:0";
  if (data === "admin:orders") return "adm:ords:a:0";
  if (data === "admin:broadcast") return "adm:bc";
  if (data === "admin:cancel_state") return "adm:cancel";
  if (data.startsWith("admin:del:")) return `adm:p:${data.slice("admin:del:".length)}`;
  return data;
}

// ---------------- Message Handler ----------------

export async function handleMessage(env, msg) {
  const from = msg.from;
  const chat = msg.chat;
  if (!from || from.is_bot || !chat) return;
  // Restrict bot interaction to private chats so group noise never triggers flows
  if (chat.type && chat.type !== "private") return;

  const chatId = chat.id;
  const admin = isAdmin(from.id, env);
  let lang = resolveLang(null, from);

  try {
    await ensureSchema(env);
    const [userRow, settings] = await Promise.all([upsertUser(env, from), loadSettings(env)]);
    lang = resolveLang(userRow, from);
    const isNew = Boolean(userRow && userRow.visit_count === 1);

  if (!admin && userRow?.is_banned) {
    await sendMessage(env, chatId, t(lang, "banned_notice"));
    return;
  }

  const text = (msg.text || "").trim();
  const parsed = parseCommand(text);

  // Register referral payload IMMEDIATELY on /start ref_<id> (even before language picker or maintenance check)
  if (parsed?.cmd === "/start" && parsed.arg) {
    const refMatch = /^ref_(\d+)$/i.exec(parsed.arg);
    if (refMatch && isNew) {
      const referrerId = parsePositiveId(refMatch[1]);
      if (referrerId && referrerId !== from.id) {
        const refResult = await registerReferral(env, settings, referrerId, userRow);
        if (refResult) {
          userRow.referred_by = referrerId;
          await sendReferralJoinedNotification(env, settings, refResult, from);
        }
      }
    }
  }

  // Maintenance mode gate (admins retain full access)
  if (!admin && settings.maintenance_mode === "1") {
    await showMaintenanceNotice(env, settings, chatId, lang);
    return;
  }

  // `/start` clears any lingering multi-step state so users/admins never get stuck
  if (parsed?.cmd === "/start") {
    await clearState(env, from.id);
    if (env.MINI_APP_URL) {
      await setMiniAppMenuButton(env, chatId, env.MINI_APP_URL, t(lang, "miniapp_open"));
    }

    // Deep-link language switch: /start fa | /start en
    const lowArg = parsed.arg.toLowerCase();
    if (lowArg === "fa" || lowArg === "en") {
      lang = lowArg;
      await setUserLang(env, from.id, lang);
      await showMainMenu(env, settings, chatId, lang, from, null, { isNew });
      return;
    }

    // Deep-link product: /start prod_<id>
    const prodMatch = /^prod_(\d+)$/i.exec(parsed.arg);
    if (prodMatch) {
      const pid = parsePositiveId(prodMatch[1]);
      if (pid) {
        await showProduct(env, settings, chatId, lang, pid, null);
        return;
      }
    }

    // Brand-new users pick language first (referral was already saved above!)
    if (isNew && !userRow?.lang_selected) {
      await sendMessage(env, chatId, `${t("fa", "choose_lang")}\n\n${t("en", "choose_lang")}`, langKeyboard());
      return;
    }

    await showMainMenu(env, settings, chatId, lang, from, null, { isNew });
    return;
  }

  // Active multi-step states MUST run before `if (!text)` so direct photo uploads work!
  if (admin) {
    const handledAdmin = await handleAdminStateMessage(env, settings, msg, lang);
    if (handledAdmin) return;
  }

  if (userRow) {
    const handledVpn = await handleVpnUserStateMessage(env, settings, msg, userRow, lang);
    if (handledVpn) return;
    const handledUser = await handleUserStateMessage(env, settings, msg, userRow, lang);
    if (handledUser) return;
  }

  if (!text) return;

  if (parsed?.cmd === "/lang") {
    await sendMessage(env, chatId, `${t("fa", "choose_lang")}\n\n${t("en", "choose_lang")}`, langKeyboard());
    return;
  }

  if (parsed?.cmd === "/vpn") {
    await showVpnHome(env, settings, chatId, lang, from.id);
    return;
  }

  if (parsed?.cmd === "/profile") {
    await showProfile(env, settings, chatId, lang, userRow || { id: from.id, first_name: from.first_name });
    return;
  }

  if (parsed?.cmd === "/wallet") {
    await showWallet(env, settings, chatId, lang, userRow || { id: from.id, wallet_balance: 0 });
    return;
  }

  if (parsed?.cmd === "/ref" || parsed?.cmd === "/invite") {
    await showReferralPage(env, settings, chatId, lang, userRow || { id: from.id });
    return;
  }

  if (parsed?.cmd === "/id" || parsed?.cmd === "/myid") {
    await sendMessage(env, chatId, t(lang, "your_id", { id: from.id }));
    return;
  }

  if (parsed?.cmd === "/help") {
    await showHelp(env, settings, chatId, lang);
    return;
  }

  if (parsed?.cmd === "/admin") {
    if (!admin) {
      await sendMessage(env, chatId, t(lang, "admin_only"));
      return;
    }
    await showAdminPanel(env, settings, chatId, lang);
    return;
  }

  if (parsed?.cmd === "/cancel") {
    const hadState = await clearState(env, from.id);
    await sendMessage(
      env,
      chatId,
      t(lang, hadState ? "cancelled" : "nothing_to_cancel"),
      mainMenuKeyboard(env, settings, lang, from.id)
    );
    return;
  }

    // Default fallback: show main menu
    await showMainMenu(env, settings, chatId, lang, from);
  } catch (err) {
    console.error("handleMessage failed", err);
    const detail = admin && err?.message ? `\n\n<code>${esc(String(err.message).slice(0, 160))}</code>` : "";
    await sendMessage(env, chatId, `${t(lang, "action_error")}${detail}`).catch(() => {});
  }
}

// ---------------- Callback Query Handler ----------------

export async function handleCallback(env, cb) {
  const from = cb.from;
  const sourceMsg = cb.message;
  const chatId = sourceMsg?.chat?.id;
  const rawData = cb.data || "";
  if (!from || !chatId) return;
  if (sourceMsg.chat.type && sourceMsg.chat.type !== "private") return;

  const data = normalizeLegacyCallback(rawData);
  const admin = isAdmin(from.id, env);
  let lang = resolveLang(null, from);

  // Single-shot answerer guarantees answerCallbackQuery is NEVER called twice
  const answerCb = createCallbackAnswerer(env, cb.id);

  try {
    if (data === "noop") {
      await answerCb();
      return;
    }

    await ensureSchema(env);
    const [userRow, settings] = await Promise.all([upsertUser(env, from), loadSettings(env)]);
    lang = resolveLang(userRow, from);

    if (!admin && userRow?.is_banned) {
      await answerCb(t(lang, "banned_notice"), true);
      return;
    }

    if (!admin && settings.maintenance_mode === "1") {
      await answerCb();
      await showMaintenanceNotice(env, settings, chatId, lang, sourceMsg);
      return;
    }

    // Clear any abandoned multi-step text/photo state when navigating via top-level menu buttons
    if (data.startsWith("menu:")) {
      await clearState(env, from.id).catch(() => {});
    }

    // Language selection (answers ONCE with toast!)
    if (data === "lang:fa" || data === "lang:en") {
      const wasFirstPick = Boolean(userRow && !userRow.lang_selected);
      lang = data === "lang:en" ? "en" : "fa";
      await setUserLang(env, from.id, lang);
      await answerCb(t(lang, "lang_changed"));
      return await showMainMenu(env, settings, chatId, lang, from, sourceMsg, { isNew: wasFirstPick });
    }

    // Admin panel & actions
    if (data === "menu:admin" || data.startsWith("adm:")) {
      return await handleAdminCallback(env, settings, cb, lang, data, answerCb);
    }

    // VPN purchase flows (legacy test callbacks are redirected to the VPN section)
    if (data === "menu:vpn" || data.startsWith("vpn:") || data.startsWith("vpnb:") || data.startsWith("vpnub:")) {
      return await handleVpnUserCallback(env, settings, cb, userRow, lang, data, answerCb);
    }

    // Order confirmation (custom toast messages inside handler)
    if (data.startsWith("cfm:")) {
      const parts = data.split(":");
      const pid = parsePositiveId(parts[1]);
      const qty = parseStrictInt(parts[2], { min: 1, max: MAX_ORDER_QTY });
      const methodCode = parts[3];
      const nonce = parts[4] || null;
      if (!pid || !qty || (methodCode !== "w" && methodCode !== "m")) {
        await answerCb();
        return await renderView(env, chatId, sourceMsg, t(lang, "unknown_action"), backKeyboard(lang));
      }
      return await handleConfirmOrder(env, settings, chatId, lang, from, pid, qty, methodCode, nonce, sourceMsg, answerCb);
    }

    // Standard user navigation
    await answerCb();

    if (data === "menu:main") return await showMainMenu(env, settings, chatId, lang, from, sourceMsg);
    if (data === "menu:lang") {
      return await renderView(env, chatId, sourceMsg, `${t("fa", "choose_lang")}\n\n${t("en", "choose_lang")}`, langKeyboard());
    }
    if (
      data === "menu:shop" ||
      data.startsWith("shop:p:") ||
      data.startsWith("shop:cp:") ||
      data.startsWith("shop:all:") ||
      data.startsWith("shop:cat:")
    ) {
      return await showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    }
    if (data.startsWith("prod:")) {
      const id = parsePositiveId(data.slice("prod:".length));
      if (!id) return await showShop(env, settings, chatId, lang, 0, sourceMsg);
      return await showProduct(env, settings, chatId, lang, id, sourceMsg);
    }
    if (data.startsWith("ord:receipt:")) {
      const orderId = parsePositiveId(data.slice("ord:receipt:".length));
      if (!orderId) {
        await answerCb();
        return renderView(env, chatId, sourceMsg, t(lang, "order_receipt_unavailable"), backKeyboard(lang, "menu:orders"));
      }
      await answerCb();
      return startOrderReceipt(env, settings, chatId, lang, from.id, orderId, sourceMsg);
    }
    if (data.startsWith("ord:")) {
      const parts = data.split(":");
      const id = parsePositiveId(parts[1]);
      const qty = parseStrictInt(parts[2] ?? "1", { min: 1, max: MAX_ORDER_QTY }) ?? 1;
      if (!id) return await showShop(env, settings, chatId, lang, 0, sourceMsg);
      return await showOrderConfirm(env, settings, chatId, lang, userRow, id, qty, sourceMsg);
    }

    if (data === "menu:orders") return await showMyOrders(env, settings, chatId, lang, from.id, 0, sourceMsg);
    if (data.startsWith("ords:p:")) {
      return await showMyOrders(env, settings, chatId, lang, from.id, parsePage(data.slice("ords:p:".length)), sourceMsg);
    }

    // Profile & Referrals
    if (data === "menu:profile") {
      return await showProfile(env, settings, chatId, lang, userRow || { id: from.id, first_name: from.first_name }, sourceMsg);
    }
    if (data === "menu:ref") {
      return await showReferralPage(env, settings, chatId, lang, userRow || { id: from.id }, sourceMsg);
    }
    if (data.startsWith("ref:list:")) {
      return await showReferralList(env, settings, chatId, lang, from.id, parsePage(data.slice("ref:list:".length)), sourceMsg);
    }

    // Wallet & Top-up
    if (data === "menu:wallet") {
      return await showWallet(env, settings, chatId, lang, userRow || { id: from.id, wallet_balance: 0 }, sourceMsg);
    }
    if (data === "wal:topup") return await showTopupAmounts(env, settings, chatId, lang, sourceMsg);
    if (data === "wal:custom") return await startCustomTopupAmount(env, settings, chatId, lang, from.id, sourceMsg);
    if (data.startsWith("wal:amt:")) {
      if (settings.wallet_enabled !== "1") {
        return await renderView(env, chatId, sourceMsg, t(lang, "wallet_disabled"), backKeyboard(lang));
      }
      const minTopup = parseStrictInt(settings.min_topup, { min: 1 }) ?? 10000;
      const amt = parseStrictInt(data.slice("wal:amt:".length), { min: minTopup, max: 1_000_000_000 });
      if (amt === null) return await showTopupAmounts(env, settings, chatId, lang, sourceMsg);
      return await startTopupReceiptStep(env, settings, chatId, lang, from.id, amt, sourceMsg);
    }
    if (data.startsWith("wal:tx:")) {
      return await showWalletTransactions(env, settings, chatId, lang, from.id, parsePage(data.slice("wal:tx:".length)), sourceMsg);
    }
    if (data.startsWith("wal:reqs:")) {
      return await showUserTopups(env, settings, chatId, lang, from.id, parsePage(data.slice("wal:reqs:".length)), sourceMsg);
    }
    if (data === "wal:cancel") {
      await clearState(env, from.id);
      return await showWallet(env, settings, chatId, lang, userRow || { id: from.id, wallet_balance: 0 }, sourceMsg);
    }

    // Info pages
    if (data === "menu:reviews") return await showTestimonials(env, settings, chatId, lang, 0, sourceMsg);
    if (data.startsWith("reviews:p:")) return await showTestimonials(env, settings, chatId, lang, parsePage(data.slice("reviews:p:".length)), sourceMsg);
    if (data === "menu:about") return await showAbout(env, settings, chatId, lang, sourceMsg);
    if (data === "menu:help") return await showHelp(env, settings, chatId, lang, sourceMsg);
    if (data === "menu:support") return await showSupport(env, settings, chatId, lang, sourceMsg);

    return await renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "unknown_action"),
      kb([[{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }]])
    );
  } catch (err) {
    console.error("handleCallback failed", data, err);
    const alert = admin && err?.message
      ? `⚠️ ${String(err.message).slice(0, 180)}`
      : t(lang, "action_error");
    await answerCb(alert, true).catch(() => {});
  }
}

// ---------------- Worker Entry ----------------

function extractSetupSecret(request) {
  const header = request.headers.get("x-setup-secret");
  if (header) return header;
  const auth = request.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return "";
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/miniapp/")) {
      return handleMiniAppApiRequest(request, env);
    }

    if (url.pathname === "/miniapp" || url.pathname === "/miniapp/") {
      if (!env.ASSETS) return new Response("Mini App assets are not configured", { status: 503 });
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      const assetUrl = new URL("/", url);
      return env.ASSETS.fetch(new Request(assetUrl, request));
    }

    // Minimal public status responses (avoid leaking config/endpoint details)
    if (url.pathname === "/" && request.method === "GET") {
      return new Response("OK", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true });
    }

    // Webhook setup endpoint: POST only, secret sent via header (never leaked in URL query string)
    if (url.pathname === "/set-webhook") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed. Send POST with header `x-setup-secret` or run scripts/set-webhook.sh.", {
          status: 405,
          headers: { allow: "POST" },
        });
      }
      if (!env.WEBHOOK_SECRET) {
        return new Response("WEBHOOK_SECRET is not configured", { status: 500 });
      }
      const provided = extractSetupSecret(request);
      if (!provided || !timingSafeEqual(provided, env.WEBHOOK_SECRET)) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (!env.BOT_TOKEN) {
        return new Response("BOT_TOKEN is not configured", { status: 500 });
      }
      const webhookUrl = `${url.origin}/webhook`;
      const result = await tg(env, "setWebhook", {
        url: webhookUrl,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: false,
      });
      const info = await tg(env, "getWebhookInfo", {});
      return Response.json({ setWebhook: result, info });
    }

    // Telegram webhook endpoint (fail-closed if WEBHOOK_SECRET is missing)
    if (url.pathname === "/webhook") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
      }
      if (!env.WEBHOOK_SECRET) {
        console.error("Refusing /webhook request because WEBHOOK_SECRET is not set");
        return new Response("WEBHOOK_SECRET is not configured", { status: 500 });
      }
      const header = request.headers.get("x-telegram-bot-api-secret-token") || "";
      if (!header || !timingSafeEqual(header, env.WEBHOOK_SECRET)) {
        return new Response("Unauthorized", { status: 401 });
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      if (!update || typeof update !== "object") {
        return new Response("Bad Request", { status: 400 });
      }

      const work = (async () => {
        try {
          if (update.message) await handleMessage(env, update.message);
          else if (update.callback_query) await handleCallback(env, update.callback_query);
        } catch (e) {
          console.error("Update handling failed", e);
        }
      })();

      if (ctx?.waitUntil) ctx.waitUntil(work);
      else await work;

      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  },
};
