// ============================================================
// Telegram Shop Bot v2 — Cloudflare Workers (Free) + D1
// Bilingual FA/EN | Shop + Profile + Referrals + Wallet + Full Admin Panel
// Webhook: POST /webhook (requires WEBHOOK_SECRET header, fail-closed)
// Setup:   POST /set-webhook with header `x-setup-secret` (or scripts/set-webhook.sh)
// ============================================================

import { t } from "./i18n.js";
import {
  clearState,
  loadSettings,
  registerReferral,
  resolveLang,
  setUserLang,
  upsertUser,
} from "./db.js";
import { backKeyboard, kb, langKeyboard, mainMenuKeyboard } from "./keyboards.js";
import { createCallbackAnswerer, renderView, sendMessage, tg } from "./telegram.js";
import {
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
  showSupport,
  showTopupAmounts,
  showUserTopups,
  showWallet,
  showWalletTransactions,
  startCustomTopupAmount,
  startTopupReceiptStep,
} from "./views.js";
import { handleAdminCallback, handleAdminStateMessage, showAdminPanel } from "./admin.js";

// ---------------- Message Handler ----------------

export async function handleMessage(env, msg) {
  const from = msg.from;
  const chat = msg.chat;
  if (!from || from.is_bot || !chat) return;
  // Restrict bot interaction to private chats so group noise never triggers flows
  if (chat.type && chat.type !== "private") return;

  const chatId = chat.id;
  const [userRow, settings] = await Promise.all([upsertUser(env, from), loadSettings(env)]);
  const admin = isAdmin(from.id, env);
  let lang = resolveLang(userRow, from);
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
    const handledUser = await handleUserStateMessage(env, settings, msg, userRow, lang);
    if (handledUser) return;
  }

  if (!text) return;

  if (parsed?.cmd === "/lang") {
    await sendMessage(env, chatId, `${t("fa", "choose_lang")}\n\n${t("en", "choose_lang")}`, langKeyboard());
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
}

// ---------------- Callback Query Handler ----------------

export async function handleCallback(env, cb) {
  const from = cb.from;
  const sourceMsg = cb.message;
  const chatId = sourceMsg?.chat?.id;
  const data = cb.data || "";
  if (!from || !chatId) return;
  if (sourceMsg.chat.type && sourceMsg.chat.type !== "private") return;

  // Single-shot answerer guarantees answerCallbackQuery is NEVER called twice
  const answerCb = createCallbackAnswerer(env, cb.id);

  if (data === "noop") {
    await answerCb();
    return;
  }

  const [userRow, settings] = await Promise.all([upsertUser(env, from), loadSettings(env)]);
  const admin = isAdmin(from.id, env);
  let lang = resolveLang(userRow, from);

  if (!admin && userRow?.is_banned) {
    await answerCb(t(lang, "banned_notice"), true);
    return;
  }

  if (!admin && settings.maintenance_mode === "1") {
    await answerCb();
    await showMaintenanceNotice(env, settings, chatId, lang, sourceMsg);
    return;
  }

  // Language selection (answers ONCE with toast!)
  if (data === "lang:fa" || data === "lang:en") {
    const wasFirstPick = Boolean(userRow && !userRow.lang_selected);
    lang = data === "lang:en" ? "en" : "fa";
    await setUserLang(env, from.id, lang);
    await answerCb(t(lang, "lang_changed"));
    return showMainMenu(env, settings, chatId, lang, from, sourceMsg, { isNew: wasFirstPick });
  }

  // Admin panel & actions
  if (data === "menu:admin" || data.startsWith("adm:")) {
    return handleAdminCallback(env, settings, cb, lang, data, answerCb);
  }

  // Order confirmation (custom toast messages inside handler)
  if (data.startsWith("cfm:")) {
    const parts = data.split(":");
    const pid = parsePositiveId(parts[1]);
    const qty = parseStrictInt(parts[2], { min: 1, max: 99 });
    const methodCode = parts[3];
    const nonce = parts[4] || null;
    if (!pid || !qty || (methodCode !== "w" && methodCode !== "m")) {
      await answerCb();
      return renderView(env, chatId, sourceMsg, t(lang, "unknown_action"), backKeyboard(lang));
    }
    return handleConfirmOrder(env, settings, chatId, lang, from, pid, qty, methodCode, nonce, sourceMsg, answerCb);
  }

  // Standard user navigation
  await answerCb();

  if (data === "menu:main") return showMainMenu(env, settings, chatId, lang, from, sourceMsg);
  if (data === "menu:lang") {
    return renderView(env, chatId, sourceMsg, `${t("fa", "choose_lang")}\n\n${t("en", "choose_lang")}`, langKeyboard());
  }
  if (data === "menu:shop") return showShop(env, settings, chatId, lang, 0, sourceMsg);
  if (data.startsWith("shop:p:")) {
    return showShop(env, settings, chatId, lang, parsePage(data.slice("shop:p:".length)), sourceMsg);
  }
  if (data.startsWith("prod:")) {
    const id = parsePositiveId(data.slice("prod:".length));
    if (!id) return showShop(env, settings, chatId, lang, 0, sourceMsg);
    return showProduct(env, settings, chatId, lang, id, sourceMsg);
  }
  if (data.startsWith("ord:")) {
    const parts = data.split(":");
    const id = parsePositiveId(parts[1]);
    const qty = parseStrictInt(parts[2] ?? "1", { min: 1, max: 99 }) ?? 1;
    if (!id) return showShop(env, settings, chatId, lang, 0, sourceMsg);
    return showOrderConfirm(env, settings, chatId, lang, userRow, id, qty, sourceMsg);
  }

  if (data === "menu:orders") return showMyOrders(env, settings, chatId, lang, from.id, 0, sourceMsg);
  if (data.startsWith("ords:p:")) {
    return showMyOrders(env, settings, chatId, lang, from.id, parsePage(data.slice("ords:p:".length)), sourceMsg);
  }

  // Profile & Referrals
  if (data === "menu:profile") {
    return showProfile(env, settings, chatId, lang, userRow || { id: from.id, first_name: from.first_name }, sourceMsg);
  }
  if (data === "menu:ref") {
    return showReferralPage(env, settings, chatId, lang, userRow || { id: from.id }, sourceMsg);
  }
  if (data.startsWith("ref:list:")) {
    return showReferralList(env, settings, chatId, lang, from.id, parsePage(data.slice("ref:list:".length)), sourceMsg);
  }

  // Wallet & Top-up
  if (data === "menu:wallet") {
    return showWallet(env, settings, chatId, lang, userRow || { id: from.id, wallet_balance: 0 }, sourceMsg);
  }
  if (data === "wal:topup") return showTopupAmounts(env, settings, chatId, lang, sourceMsg);
  if (data === "wal:custom") return startCustomTopupAmount(env, settings, chatId, lang, from.id, sourceMsg);
  if (data.startsWith("wal:amt:")) {
    if (settings.wallet_enabled !== "1") {
      return renderView(env, chatId, sourceMsg, t(lang, "wallet_disabled"), backKeyboard(lang));
    }
    const minTopup = parseStrictInt(settings.min_topup, { min: 1 }) ?? 10000;
    const amt = parseStrictInt(data.slice("wal:amt:".length), { min: minTopup, max: 1_000_000_000 });
    if (amt === null) return showTopupAmounts(env, settings, chatId, lang, sourceMsg);
    return startTopupReceiptStep(env, settings, chatId, lang, from.id, amt, sourceMsg);
  }
  if (data.startsWith("wal:tx:")) {
    return showWalletTransactions(env, settings, chatId, lang, from.id, parsePage(data.slice("wal:tx:".length)), sourceMsg);
  }
  if (data.startsWith("wal:reqs:")) {
    return showUserTopups(env, settings, chatId, lang, from.id, parsePage(data.slice("wal:reqs:".length)), sourceMsg);
  }
  if (data === "wal:cancel") {
    await clearState(env, from.id);
    return showWallet(env, settings, chatId, lang, userRow || { id: from.id, wallet_balance: 0 }, sourceMsg);
  }

  // Info pages
  if (data === "menu:about") return showAbout(env, settings, chatId, lang, sourceMsg);
  if (data === "menu:help") return showHelp(env, settings, chatId, lang, sourceMsg);
  if (data === "menu:support") return showSupport(env, settings, chatId, lang, sourceMsg);

  return renderView(
    env,
    chatId,
    sourceMsg,
    t(lang, "unknown_action"),
    kb([[{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }]])
  );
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
