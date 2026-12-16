// VPN plans: volume-based servers are priced by GB/day; unlimited servers are priced per user/month.
// Legacy test-link records remain in D1 for safety, but no test-server section or claim action is exposed.

import { t } from "./i18n.js";
import { cardTransferDetails } from "./card-payment.js";
import {
  VPN_MAX_DAYS,
  VPN_MAX_GB,
  VPN_MIN_DAYS,
  VPN_MIN_GB,
  addVpnTestLinks,
  awardReferralCommission,
  calcVpnPrice,
  claimVpnTestLink,
  clearState,
  clearUnusedVpnTestLinks,
  countVpnServers,
  countVpnTestLinks,
  createVpnServer,
  deleteVpnServerSafe,
  deleteVpnTestLink,
  getAdminCounters,
  getState,
  getUser,
  getUserLangById,
  getVpnPoolStats,
  getVpnServer,
  listVpnServers,
  listVpnTestLinks,
  loadSettings,
  loadVpnPricing,
  placeVpnOrder,
  setSetting,
  setState,
  toggleVpnServerActive,
  updateVpnServerField,
} from "./db.js";
import { adminMenuKeyboard, backKeyboard, kb, mainMenuKeyboard, paginationRow } from "./keyboards.js";
import { currencyLabel, getPageSize } from "./settings-schema.js";
import { notifyUser, renderView, sendMessage } from "./telegram.js";
import {
  esc,
  fmtPrice,
  formatShortDate,
  getAdminIds,
  iranDateKey,
  parseCommand,
  parsePage,
  parsePositiveId,
  parseStrictInt,
  randomNonce,
  truncate,
  userLink,
} from "./utils.js";
import { payMethodLabel, sendReferralCommissionNotification, statusLabel } from "./views.js";
import { ECONOMY_PLAN_PRICES, isTunnelVpnServer, isUnlimitedVpnServer, volumeRetailPriceForServer, vpnUnlimitedPlanPrice } from "./vpn-pricing.js";

const GB_PRESETS = [1, 5, 10, 20, 30, 50, 100, 150, 200, 300, 500, 1000];
const DAY_PRESETS = [1, 3, 7, 10, 14, 15, 20, 30];

const VPN_FIELD_MAP = {
  nf: { col: "name_fa", kind: "required", labelKey: "edit_name_fa" },
  ne: { col: "name_en", kind: "required", labelKey: "edit_name_en" },
  fl: { col: "flag", kind: "flag", labelKey: "vpn_edit_flag" },
  df: { col: "description_fa", kind: "text", labelKey: "edit_desc_fa" },
  de: { col: "description_en", kind: "text", labelKey: "edit_desc_en" },
  pg: { col: "price_per_gb", kind: "price", labelKey: "vpn_edit_price_gb" },
  pd: { col: "price_per_day", kind: "price", labelKey: "vpn_edit_price_day" },
  bp: { col: "base_price", kind: "price", labelKey: "vpn_edit_base_price" },
  ng: { col: "min_gb", kind: "gb", labelKey: "vpn_edit_min_gb" },
  xg: { col: "max_gb", kind: "gb", labelKey: "vpn_edit_max_gb" },
  nd: { col: "min_days", kind: "days", labelKey: "vpn_edit_min_days" },
  xd: { col: "max_days", kind: "days", labelKey: "vpn_edit_max_days" },
  so: { col: "sort_order", kind: "sort", labelKey: "cat_edit_sort" },
};

export function vpnServerName(s, lang) {
  if (!s) return "VPN";
  return lang === "en" ? s.name_en || s.name_fa || "VPN" : s.name_fa || s.name_en || "VPN";
}

export function vpnServerTitle(s, lang) {
  const flag = (s?.flag || "🌐").trim();
  const name = vpnServerName(s, lang);
  return flag ? `${flag} ${name}` : name;
}

function serverBounds(s) {
  const minGb = Math.max(VPN_MIN_GB, Math.min(VPN_MAX_GB, Number(s?.min_gb) || VPN_MIN_GB));
  const maxGb = Math.max(minGb, Math.min(VPN_MAX_GB, Number(s?.max_gb) || VPN_MAX_GB));
  const minDays = Math.max(VPN_MIN_DAYS, Math.min(VPN_MAX_DAYS, Number(s?.min_days) || VPN_MIN_DAYS));
  const maxDays = Math.max(minDays, Math.min(VPN_MAX_DAYS, Number(s?.max_days) || VPN_MAX_DAYS));
  return { minGb, maxGb, minDays, maxDays };
}

function economyTariffLines(lang, pricing = null) {
  return [1, 2, 3].map((months) => t(lang, "vpn_economy_tariff_month_line", {
    months: t(lang, "vpn_month_unit", { months }),
    one: fmtPrice(pricing?.economy?.[months]?.[1] ?? ECONOMY_PLAN_PRICES[months][1]),
    two: fmtPrice(pricing?.economy?.[months]?.[2] ?? ECONOMY_PLAN_PRICES[months][2]),
    three: fmtPrice(pricing?.economy?.[months]?.[3] ?? ECONOMY_PLAN_PRICES[months][3]),
  })).join("\n");
}

function buildPriceLines(s, settings, lang) {
  const cur = esc(currencyLabel(settings, lang));
  const lines = [t(lang, "vpn_price_gb_line", { price: fmtPrice(s.price_per_gb || 0), currency: cur })];
  if ((s.price_per_day || 0) > 0) {
    lines.push(t(lang, "vpn_price_day_line", { price: fmtPrice(s.price_per_day), currency: cur }));
  }
  if ((s.base_price || 0) > 0) {
    lines.push(t(lang, "vpn_base_price_line", { price: fmtPrice(s.base_price), currency: cur }));
  }
  return lines;
}

function chunkButtons(items, perRow = 4) {
  const rows = [];
  for (let i = 0; i < items.length; i += perRow) {
    rows.push(items.slice(i, i + perRow));
  }
  return rows;
}

// ============================================================
// BUYER-FACING VPN PURCHASE VIEWS
// ============================================================

export async function showVpnHome(env, settings, chatId, lang, _userId = null, sourceMsg = null) {
  if (settings.vpn_enabled === "0") {
    return renderView(env, chatId, sourceMsg, t(lang, "vpn_disabled"), backKeyboard(lang));
  }
  const servers = await listVpnServers(env, { activeOnly: true, limit: 30, offset: 0 });
  const rows = [];

  for (const s of servers) {
    rows.push([
      {
        text: vpnServerName(s, lang),
        callback_data: `vpn:s:${s.id}`,
      },
    ]);
  }

  rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);

  const text = servers.length
    ? t(lang, "vpn_home_title")
    : `${t(lang, "vpn_home_title")}\n\n${t(lang, "vpn_no_servers")}`;
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

/**
 * Automatically lists every active server from `vpn_servers` ("Buy VPN") inside "Get Test Server",
 * so the admin never has to enter servers twice. Each button pulls instantly from admin memory:
 * dedicated server links first, then automatic fallback to the shared test pool.
 */
export async function showVpnServer(env, settings, chatId, lang, userId, serverId, sourceMsg = null) {
  const s = await getVpnServer(env, serverId);
  if (!s || Number(s.is_active) !== 1) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "vpn_server_not_found"),
      kb([[{ text: t(lang, "back"), callback_data: "menu:vpn" }]])
    );
  }

  const { minGb, maxGb, minDays, maxDays } = serverBounds(s);
  const pricing = await loadVpnPricing(env);
  const desc = lang === "en" ? s.description_en || s.description_fa || "" : s.description_fa || s.description_en || "";
  const lines = [
    `<b>${esc(vpnServerTitle(s, lang))}</b>`,
    ...(desc ? ["", esc(desc)] : []),
    "",
    ...(isTunnelVpnServer(s)
      ? [t(lang, "vpn_tunnel_tariffs", {
          one: fmtPrice(pricing.tunnel[1]), two: fmtPrice(pricing.tunnel[2]), three: fmtPrice(pricing.tunnel[3]),
          currency: esc(currencyLabel(settings, lang)),
        })]
      : isUnlimitedVpnServer(s)
        ? [
            t(lang, "vpn_economy_tariff_title", { currency: esc(currencyLabel(settings, lang)) }),
            economyTariffLines(lang, pricing),
          ]
        : [...buildPriceLines(s, settings, lang), t(lang, "vpn_range_gb_line", { min: minGb, max: maxGb }), t(lang, "vpn_range_days_line", { min: minDays, max: maxDays })]),
  ];

  const rows = [[{
    text: t(lang, "vpn_buy_btn"),
    callback_data: isUnlimitedVpnServer(s) ? `vpn:ud:${s.id}` : `vpn:gb:${s.id}`,
  }]];



  rows.push([{ text: t(lang, "back"), callback_data: "menu:vpn" }]);
  return renderView(env, chatId, sourceMsg, lines.join("\n"), kb(rows));
}

export async function showVpnGbPicker(env, settings, chatId, lang, serverId, sourceMsg = null) {
  const s = await getVpnServer(env, serverId);
  if (!s || Number(s.is_active) !== 1) return showVpnHome(env, settings, chatId, lang, null, sourceMsg);
  if (isUnlimitedVpnServer(s)) return showVpnHome(env, settings, chatId, lang, null, sourceMsg);

  const { minGb, maxGb } = serverBounds(s);
  const presets = GB_PRESETS.filter((g) => g >= minGb && g <= maxGb);
  if (!presets.includes(minGb)) presets.unshift(minGb);
  if (!presets.includes(maxGb) && maxGb !== minGb) presets.push(maxGb);
  const unique = [...new Set(presets)].sort((a, b) => a - b);

  const buttons = unique.map((g) => ({
    text: t(lang, "vpn_gb_unit", { gb: g }),
    callback_data: `vpn:day:${s.id}:${g}`,
  }));
  const rows = chunkButtons(buttons, 4);
  rows.push([{ text: t(lang, "vpn_custom_gb_btn", { min: minGb, max: maxGb }), callback_data: `vpn:gbc:${s.id}` }]);
  rows.push([{ text: t(lang, "back"), callback_data: `vpn:s:${s.id}` }]);

  const cur = esc(currencyLabel(settings, lang));
  const text = t(lang, "vpn_pick_gb_title", {
    server: esc(vpnServerTitle(s, lang)),
    min: minGb,
    max: maxGb,
    price_gb: fmtPrice(s.price_per_gb || 0),
    currency: cur,
  });
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

export async function showVpnDaysPicker(env, settings, chatId, lang, serverId, gb, sourceMsg = null) {
  const s = await getVpnServer(env, serverId);
  if (!s || Number(s.is_active) !== 1 || isUnlimitedVpnServer(s)) {
    return showVpnHome(env, settings, chatId, lang, null, sourceMsg);
  }

  const { minGb, maxGb, minDays, maxDays } = serverBounds(s);
  const safeGb = Math.max(minGb, Math.min(maxGb, gb));

  const presets = DAY_PRESETS.filter((d) => d >= minDays && d <= maxDays);
  if (!presets.includes(minDays)) presets.unshift(minDays);
  if (!presets.includes(maxDays) && maxDays !== minDays) presets.push(maxDays);
  const unique = [...new Set(presets)].sort((a, b) => a - b);

  const buttons = unique.map((d) => ({
    text: t(lang, "duration_days_unit", { days: d }),
    callback_data: `vpn:cfm:${s.id}:${safeGb}:${d}`,
  }));
  const rows = chunkButtons(buttons, 4);
  rows.push([
    {
      text: t(lang, "vpn_custom_days_btn", { min: minDays, max: maxDays }),
      callback_data: `vpn:dayc:${s.id}:${safeGb}`,
    },
  ]);
  rows.push([{ text: t(lang, "back"), callback_data: `vpn:gb:${s.id}` }]);

  const text = t(lang, "vpn_pick_days_title", {
    server: esc(vpnServerTitle(s, lang)),
    gb: safeGb,
    min: minDays,
    max: maxDays,
  });
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

export async function showVpnConfirm(env, settings, chatId, lang, userRow, serverId, gb, days, sourceMsg = null) {
  const s = await getVpnServer(env, serverId);
  if (!s || Number(s.is_active) !== 1 || isUnlimitedVpnServer(s)) {
    return showVpnHome(env, settings, chatId, lang, userRow?.id, sourceMsg);
  }

  const { minGb, maxGb, minDays, maxDays } = serverBounds(s);
  const safeGb = Math.max(minGb, Math.min(maxGb, gb));
  const safeDays = Math.max(minDays, Math.min(maxDays, days));
  const total = calcVpnPrice(s, safeGb, safeDays) ?? 0;
  const cur = esc(currencyLabel(settings, lang));
  const balance = userRow?.wallet_balance || 0;
  const walletOn = settings.wallet_enabled === "1";
  const manualOn = settings.manual_order_enabled === "1";

  const lines = [
    t(lang, "confirm_order_title"),
    "",
    `🔐 <b>${esc(vpnServerTitle(s, lang))}</b>`,
    t(lang, "vpn_order_gb_line", { gb: safeGb }),
    t(lang, "product_duration_line", { days: safeDays }),
    ...buildPriceLines(s, settings, lang),
    t(lang, "order_total_line", { total: fmtPrice(total), currency: cur }),
  ];
  if (walletOn) {
    lines.push(t(lang, "wallet_balance_line", { balance: fmtPrice(balance), currency: cur }));
  }
  lines.push("", t(lang, "vpn_paid_manual_note"));

  const nonce = randomNonce(4);
  const rows = [];
  if (walletOn) {
    rows.push([{ text: t(lang, "pay_with_wallet"), callback_data: `vpnb:${s.id}:${safeGb}:${safeDays}:w:${nonce}` }]);
  }
  if (manualOn) {
    rows.push([{ text: t(lang, "pay_manual"), callback_data: `vpnb:${s.id}:${safeGb}:${safeDays}:m:${nonce}` }]);
  }
  if (!walletOn && !manualOn) {
    lines.push("", t(lang, "no_payment_methods"));
  }
  rows.push([
    { text: t(lang, "vpn_change_gb_btn"), callback_data: `vpn:gb:${s.id}` },
    { text: t(lang, "vpn_change_days_btn"), callback_data: `vpn:day:${s.id}:${safeGb}` },
  ]);
  rows.push([{ text: t(lang, "cancel"), callback_data: `vpn:s:${s.id}` }]);

  return renderView(env, chatId, sourceMsg, lines.join("\n"), kb(rows));
}

export async function showVpnUnlimitedConfirm(env, settings, chatId, lang, userRow, serverId, months, users, sourceMsg = null) {
  const server = await getVpnServer(env, serverId);
  if (!server || !isUnlimitedVpnServer(server) || Number(server.is_active) !== 1 ||
      !Number.isInteger(months) || months < 1 || months > 3 || !Number.isInteger(users) || users < 1 || users > 3) {
    return showVpnHome(env, settings, chatId, lang, userRow?.id, sourceMsg);
  }
  if (isTunnelVpnServer(server) && users !== 1) {
    return showVpnHome(env, settings, chatId, lang, userRow?.id, sourceMsg);
  }
  const total = vpnUnlimitedPlanPrice(server, months, users, await loadVpnPricing(env));
  if (!Number.isSafeInteger(total)) return showVpnHome(env, settings, chatId, lang, userRow?.id, sourceMsg);
  const currency = esc(currencyLabel(settings, lang));
  const walletOn = settings.wallet_enabled === "1";
  const manualOn = settings.manual_order_enabled === "1";
  const lines = [
    t(lang, "confirm_order_title"),
    "",
    `🔐 <b>${esc(vpnServerTitle(server, lang))}</b>`,
    t(lang, "vpn_month_users_line", { months: t(lang, "vpn_month_unit", { months }), users }),
    ...(isTunnelVpnServer(server)
      ? [t(lang, "vpn_tunnel_plan_total", { months, price: fmtPrice(total), currency })]
      : [t(lang, "vpn_economy_plan_total", { months, users, price: fmtPrice(total), currency })]),
    t(lang, "order_total_line", { total: fmtPrice(total), currency }),
  ];
  if (walletOn) lines.push(t(lang, "wallet_balance_line", { balance: fmtPrice(userRow?.wallet_balance || 0), currency }));
  lines.push("", t(lang, "vpn_paid_manual_note"));

  const nonce = randomNonce(4);
  const rows = [];
  if (walletOn) rows.push([{ text: t(lang, "pay_with_wallet"), callback_data: `vpnub:${server.id}:${months}:${users}:w:${nonce}` }]);
  if (manualOn) rows.push([{ text: t(lang, "pay_manual"), callback_data: `vpnub:${server.id}:${months}:${users}:m:${nonce}` }]);
  if (!walletOn && !manualOn) lines.push("", t(lang, "no_payment_methods"));
  rows.push(isTunnelVpnServer(server)
    ? [{ text: t(lang, "vpn_change_months_btn"), callback_data: `vpn:um:${server.id}` }]
    : [
        { text: t(lang, "vpn_change_months_btn"), callback_data: `vpn:um:${server.id}` },
        { text: t(lang, "vpn_change_users_btn"), callback_data: `vpn:uu:${server.id}:${months}` },
      ]);
  rows.push([{ text: t(lang, "cancel"), callback_data: `vpn:s:${server.id}` }]);
  return renderView(env, chatId, sourceMsg, lines.join("\n"), kb(rows));
}

async function handleVpnBuyConfirm(
  env,
  settings,
  chatId,
  lang,
  from,
  serverId,
  gb,
  days,
  methodCode,
  nonce,
  sourceMsg,
  answerCb,
  months = 0,
  users = 0
) {
  if (settings.vpn_enabled === "0") {
    await answerCb(t(lang, "vpn_disabled"), true);
    return;
  }
  const paymentMethod = methodCode === "w" ? "wallet" : "manual";
  if (paymentMethod === "wallet" && settings.wallet_enabled !== "1") {
    await answerCb(t(lang, "wallet_disabled"), true);
    return;
  }
  if (paymentMethod === "manual" && settings.manual_order_enabled !== "1") {
    await answerCb(t(lang, "no_payment_methods"), true);
    return;
  }

  let result;
  try {
    result = await placeVpnOrder(env, { userId: from.id, serverId, gb, days, months, users, paymentMethod, nonce });
  } catch (e) {
    console.error("placeVpnOrder failed", e);
    await answerCb();
    return renderView(env, chatId, sourceMsg, t(lang, "order_failed"), backKeyboard(lang, "menu:vpn"));
  }

  const cur = esc(currencyLabel(settings, lang));
  if (!result.ok) {
    if (result.reason === "duplicate") {
      await answerCb(t(lang, "duplicate_order_toast"), false);
      return;
    }
    if (result.reason === "invalid_gb") {
      await answerCb(t(lang, "vpn_invalid_gb", { min: result.minGb, max: result.maxGb }), true);
      const server = await getVpnServer(env, serverId);
      return isUnlimitedVpnServer(server)
        ? showVpnHome(env, settings, chatId, lang, from.id, sourceMsg)
        : showVpnGbPicker(env, settings, chatId, lang, serverId, sourceMsg);
    }
    if (result.reason === "invalid_days") {
      await answerCb(t(lang, "vpn_invalid_days", { min: result.minDays, max: result.maxDays }), true);
      const server = await getVpnServer(env, serverId);
      return isUnlimitedVpnServer(server)
        ? showVpnHome(env, settings, chatId, lang, from.id, sourceMsg)
        : showVpnDaysPicker(env, settings, chatId, lang, serverId, gb, sourceMsg);
    }
    if (result.reason === "insufficient_balance") {
      await answerCb(
        t(lang, "insufficient_balance_toast", {
          missing: fmtPrice(result.missing),
          currency: currencyLabel(settings, lang),
        }),
        false
      );
      const rows = [[{ text: t(lang, "wallet_topup_btn"), callback_data: "wal:topup" }]];
      if (settings.manual_order_enabled === "1") {
        rows.push([
          {
            text: t(lang, "pay_manual"),
            callback_data: months > 0
              ? `vpnub:${serverId}:${months}:${users}:m:${randomNonce(4)}`
              : `vpnb:${serverId}:${gb}:${days}:m:${randomNonce(4)}`,
          },
        ]);
      }
      rows.push([{ text: t(lang, "back"), callback_data: months > 0
        ? `vpn:ucfm:${serverId}:${months}:${users}`
        : `vpn:cfm:${serverId}:${gb}:${days}` }]);
      return renderView(
        env,
        chatId,
        sourceMsg,
        t(lang, "insufficient_balance_msg", {
          total: fmtPrice(result.totalPrice),
          balance: fmtPrice(result.balance),
          missing: fmtPrice(result.missing),
          currency: cur,
        }),
        kb(rows)
      );
    }
    await answerCb();
    return renderView(env, chatId, sourceMsg, t(lang, "vpn_server_not_found"), backKeyboard(lang, "menu:vpn"));
  }

  await answerCb();

  const label = result.months > 0
    ? `${vpnServerTitle(result.server, lang)} (${t(lang, "vpn_month_users_line", { months: t(lang, "vpn_month_unit", { months: result.months }), users: result.users })})`
    : `${vpnServerTitle(result.server, lang)} (${result.gb} GB • ${t(lang, "duration_days_unit", { days: result.days })})`;
  const paymentInfo = paymentMethod === "wallet" ? null : cardTransferDetails(settings, lang, result.totalPrice);
  const userMsg =
    paymentMethod === "wallet"
      ? t(lang, "order_created_wallet", {
          id: result.orderId,
          product: esc(label),
          qty: 1,
          price: fmtPrice(result.totalPrice),
          balance: fmtPrice(result.balanceAfter),
          currency: cur,
        })
      : t(lang, "order_created_manual", {
          id: result.orderId,
          product: esc(label),
          qty: 1,
          payment_details: paymentInfo.details,
        });
  const userRows = [
    ...(paymentInfo?.copyButtons || []),
    ...(paymentMethod === "wallet" ? [] : [[{ text: t(lang, "order_receipt_btn"), callback_data: `ord:receipt:${result.orderId}` }]]),
    [{ text: t(lang, "my_orders"), callback_data: "menu:orders" }],
    [{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }],
  ];

  await renderView(env, chatId, sourceMsg, userMsg, kb(userRows));

  if (result.status === "paid") {
    const comm = await awardReferralCommission(env, settings, result.orderId);
    if (comm) await sendReferralCommissionNotification(env, settings, comm);
  }

  // Notify admins (manual delivery for paid VPN plans)
  for (const aid of getAdminIds(env)) {
    const aLang = await getUserLangById(env, aid, "fa");
    const aCur = esc(currencyLabel(settings, aLang));
    const aRows = [];
    if (result.status === "pending") {
      aRows.push([{ text: t(aLang, "btn_approve_and_deliver"), callback_data: `adm:opayd:${result.orderId}` }]);
      aRows.push([
        { text: t(aLang, "btn_approve_order"), callback_data: `adm:opay:${result.orderId}` },
        { text: "❌", callback_data: `adm:ocan:${result.orderId}` },
      ]);
    } else if (result.status === "paid") {
      aRows.push([{ text: t(aLang, "btn_deliver_order"), callback_data: `adm:odel:${result.orderId}` }]);
    }
    aRows.push([{ text: t(aLang, "view_order_btn", { id: result.orderId }), callback_data: `adm:o:${result.orderId}` }]);

    const extraSpecs = result.months > 0
      ? `\n${t(aLang, "vpn_month_users_line", { months: t(aLang, "vpn_month_unit", { months: result.months }), users: result.users })}`
      : `\n${t(aLang, "vpn_order_gb_line", { gb: result.gb })}\n${t(aLang, "product_duration_line", { days: result.days })}`;
    await notifyUser(
      env,
      aid,
      t(aLang, "new_order_admin", {
        id: result.orderId,
        customer: userLink(from.id, from.first_name, from.username),
        user_id: from.id,
        product: esc(vpnServerTitle(result.server, aLang)),
        qty: 1,
        duration_line: extraSpecs,
        price: fmtPrice(result.totalPrice),
        currency: aCur,
        method: payMethodLabel(aLang, result.paymentMethod),
        status: statusLabel(aLang, result.status),
      }),
      kb(aRows)
    );
  }
}

export async function handleVpnUserCallback(env, settings, cb, userRow, lang, data, answerCb) {
  const from = cb.from;
  const chatId = cb.message.chat.id;
  const sourceMsg = cb.message;

  if (data === "vpn:tests" || data === "vpn:test" || data.startsWith("vpn:test:")) {
    await answerCb();
    return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
  }

  if (data.startsWith("vpnub:")) {
    const parts = data.split(":");
    const sid = parsePositiveId(parts[1]);
    const months = parseStrictInt(parts[2], { min: 1, max: 3 });
    const users = parseStrictInt(parts[3], { min: 1, max: 3 });
    const methodCode = parts[4];
    const nonce = parts[5] || null;
    if (!sid || !months || !users || (methodCode !== "w" && methodCode !== "m")) {
      await answerCb();
      return renderView(env, chatId, sourceMsg, t(lang, "unknown_action"), backKeyboard(lang, "menu:vpn"));
    }
    return handleVpnBuyConfirm(env, settings, chatId, lang, from, sid, 0, 0, methodCode, nonce, sourceMsg, answerCb, months, users);
  }

  if (data.startsWith("vpnb:")) {
    const parts = data.split(":");
    const sid = parsePositiveId(parts[1]);
    const gb = parseStrictInt(parts[2], { min: 0, max: VPN_MAX_GB });
    const days = parseStrictInt(parts[3], { min: VPN_MIN_DAYS, max: VPN_MAX_DAYS });
    const methodCode = parts[4];
    const nonce = parts[5] || null;
    if (!sid || gb === null || !days || (methodCode !== "w" && methodCode !== "m")) {
      await answerCb();
      return renderView(env, chatId, sourceMsg, t(lang, "unknown_action"), backKeyboard(lang, "menu:vpn"));
    }
    return handleVpnBuyConfirm(env, settings, chatId, lang, from, sid, gb, days, methodCode, nonce, sourceMsg, answerCb);
  }

  await answerCb();

  if (data === "menu:vpn") {
    return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
  }
  if (data.startsWith("vpn:s:")) {
    const sid = parsePositiveId(data.slice("vpn:s:".length));
    if (!sid) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    return showVpnServer(env, settings, chatId, lang, from.id, sid, sourceMsg);
  }
  if (data.startsWith("vpn:ud:") || data.startsWith("vpn:um:")) {
    const sid = parsePositiveId(data.split(":")[2]);
    const server = sid ? await getVpnServer(env, sid) : null;
    if (!server || !isUnlimitedVpnServer(server) || Number(server.is_active) !== 1) {
      return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    }
    const pricing = await loadVpnPricing(env);
    const rows = [[1, 2, 3].map((months) => ({
      text: t(lang, "vpn_month_unit", { months }),
      callback_data: isTunnelVpnServer(server)
        ? `vpn:ucfm:${sid}:${months}:1`
        : `vpn:uu:${sid}:${months}`,
    }))];
    rows.push([{ text: t(lang, "back"), callback_data: `vpn:s:${sid}` }]);
    const title = isTunnelVpnServer(server)
      ? t(lang, "vpn_pick_tunnel_months_title", {
          server: esc(vpnServerTitle(server, lang)),
          one: fmtPrice(pricing.tunnel[1]),
          two: fmtPrice(pricing.tunnel[2]),
          three: fmtPrice(pricing.tunnel[3]),
          currency: esc(currencyLabel(settings, lang)),
        })
      : t(lang, "vpn_pick_economy_months_title", {
          server: esc(vpnServerTitle(server, lang)),
          currency: esc(currencyLabel(settings, lang)),
          tariffs: economyTariffLines(lang, pricing),
        });
    return renderView(env, chatId, sourceMsg, title, kb(rows));
  }
  if (data.startsWith("vpn:uu:")) {
    const [, , rawSid, rawMonths] = data.split(":");
    const sid = parsePositiveId(rawSid);
    const months = parseStrictInt(rawMonths, { min: 1, max: 3 });
    const server = sid ? await getVpnServer(env, sid) : null;
    if (!server || !isUnlimitedVpnServer(server) || !months || Number(server.is_active) !== 1) {
      return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    }
    if (isTunnelVpnServer(server)) {
      return showVpnUnlimitedConfirm(env, settings, chatId, lang, userRow, sid, months, 1, sourceMsg);
    }
    const pricing = await loadVpnPricing(env);
    const rows = [[1, 2, 3].map((users) => ({
      text: `${t(lang, "vpn_users_unit", { users })} — ${fmtPrice(pricing.economy[months][users])} ${currencyLabel(settings, lang)}`,
      callback_data: `vpn:ucfm:${sid}:${months}:${users}`,
    }))];
    rows.push([{ text: t(lang, "back"), callback_data: `vpn:um:${sid}` }]);
    return renderView(env, chatId, sourceMsg,
      t(lang, "vpn_pick_users_title", { months: t(lang, "vpn_month_unit", { months }) }), kb(rows));
  }
  if (data.startsWith("vpn:ucfm:")) {
    const [, , rawSid, rawMonths, rawUsers] = data.split(":");
    const sid = parsePositiveId(rawSid);
    const months = parseStrictInt(rawMonths, { min: 1, max: 3 });
    const users = parseStrictInt(rawUsers, { min: 1, max: 3 });
    if (!sid || !months || !users) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    return showVpnUnlimitedConfirm(env, settings, chatId, lang, userRow, sid, months, users, sourceMsg);
  }
  // Old custom-day controls for unlimited plans now route to the monthly selector.
  if (data.startsWith("vpn:udc:")) {
    const sid = parsePositiveId(data.slice("vpn:udc:".length));
    return handleVpnUserCallback(env, settings, cb, userRow, lang, `vpn:um:${sid}`, answerCb);
  }

  if (data.startsWith("vpn:gb:")) {
    const sid = parsePositiveId(data.slice("vpn:gb:".length));
    if (!sid) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    return showVpnGbPicker(env, settings, chatId, lang, sid, sourceMsg);
  }
  if (data.startsWith("vpn:gbc:")) {
    const sid = parsePositiveId(data.slice("vpn:gbc:".length));
    const s = sid ? await getVpnServer(env, sid) : null;
    if (!s || Number(s.is_active) !== 1) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    const { minGb, maxGb } = serverBounds(s);
    await setState(env, from.id, "vpn_custom_gb", 0, { serverId: s.id });
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "vpn_custom_gb_prompt", { server: esc(vpnServerTitle(s, lang)), min: minGb, max: maxGb }),
      kb([[{ text: t(lang, "cancel"), callback_data: `vpn:gb:${s.id}` }]])
    );
  }
  if (data.startsWith("vpn:day:")) {
    const parts = data.split(":");
    const sid = parsePositiveId(parts[2]);
    const gb = parseStrictInt(parts[3], { min: VPN_MIN_GB, max: VPN_MAX_GB });
    if (!sid || !gb) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    return showVpnDaysPicker(env, settings, chatId, lang, sid, gb, sourceMsg);
  }
  if (data.startsWith("vpn:dayc:")) {
    const parts = data.split(":");
    const sid = parsePositiveId(parts[2]);
    const gb = parseStrictInt(parts[3], { min: VPN_MIN_GB, max: VPN_MAX_GB });
    const s = sid ? await getVpnServer(env, sid) : null;
    if (!s || !gb || Number(s.is_active) !== 1) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    const { minDays, maxDays } = serverBounds(s);
    await setState(env, from.id, "vpn_custom_days", 0, { serverId: s.id, gb });
    return renderView(
      env,
      chatId,
      sourceMsg,
      gb === 0
        ? t(lang, "vpn_custom_days_unlimited_prompt", { min: minDays, max: maxDays })
        : t(lang, "vpn_custom_days_prompt", { server: esc(vpnServerTitle(s, lang)), gb, min: minDays, max: maxDays }),
      kb([[{ text: t(lang, "cancel"), callback_data: gb === 0 ? `vpn:ud:${s.id}` : `vpn:day:${s.id}:${gb}` }]])
    );
  }
  if (data.startsWith("vpn:cfm:")) {
    const parts = data.split(":");
    const sid = parsePositiveId(parts[2]);
    const gb = parseStrictInt(parts[3], { min: 0, max: VPN_MAX_GB });
    const days = parseStrictInt(parts[4], { min: VPN_MIN_DAYS, max: VPN_MAX_DAYS });
    if (!sid || gb === null || !days) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    const selectedServer = await getVpnServer(env, sid);
    if (isUnlimitedVpnServer(selectedServer)) {
      return handleVpnUserCallback(env, settings, cb, userRow, lang, `vpn:um:${sid}`, answerCb);
    }
    return showVpnConfirm(env, settings, chatId, lang, userRow, sid, gb, days, sourceMsg);
  }

  return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
}

export async function handleVpnUserStateMessage(env, settings, msg, userRow, lang) {
  const stateRow = await getState(env, userRow.id);
  if (!stateRow) return false;
  if (stateRow.state !== "vpn_custom_gb" && stateRow.state !== "vpn_custom_days") return false;

  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  if (parseCommand(text)?.cmd === "/cancel") {
    await clearState(env, userRow.id);
    await sendMessage(env, chatId, t(lang, "cancelled"), mainMenuKeyboard(env, settings, lang, userRow.id));
    return true;
  }

  const sid = stateRow.data?.serverId;
  const s = sid ? await getVpnServer(env, sid) : null;
  if (!s || Number(s.is_active) !== 1) {
    await clearState(env, userRow.id);
    await sendMessage(env, chatId, t(lang, "vpn_server_not_found"), mainMenuKeyboard(env, settings, lang, userRow.id));
    return true;
  }

  if (isUnlimitedVpnServer(s)) {
    await clearState(env, userRow.id);
    await sendMessage(env, chatId, t(lang, "vpn_use_monthly_flow"), kb([
      [{ text: t(lang, "vpn_buy_btn"), callback_data: `vpn:um:${s.id}` }],
      [{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }],
    ]));
    return true;
  }

  const { minGb, maxGb, minDays, maxDays } = serverBounds(s);
  if (stateRow.state === "vpn_custom_gb") {
    const gb = parseStrictInt(text, { min: minGb, max: maxGb });
    if (gb === null) {
      await sendMessage(env, chatId, t(lang, "vpn_invalid_gb", { min: minGb, max: maxGb }));
      return true;
    }
    await clearState(env, userRow.id);
    await showVpnDaysPicker(env, settings, chatId, lang, s.id, gb, null);
    return true;
  }

  const gb = isUnlimitedVpnServer(s)
    ? 0
    : Math.max(minGb, Math.min(maxGb, Number(stateRow.data?.gb) || minGb));
  const days = parseStrictInt(text, { min: minDays, max: maxDays });
  if (days === null) {
    await sendMessage(env, chatId, t(lang, "vpn_invalid_days", { min: minDays, max: maxDays }));
    return true;
  }
  await clearState(env, userRow.id);
  const freshUser = (await getUser(env, userRow.id)) || userRow;
  await showVpnConfirm(env, settings, chatId, lang, freshUser, s.id, gb, days, null);
  return true;
}

// ============================================================
// ADMIN-FACING VPN SERVERS & SHARED/DEDICATED TEST LINK POOL
// ============================================================

export async function showAdminVpnServers(env, settings, chatId, lang, page = 0, sourceMsg = null) {
  const pageSize = Math.max(getPageSize(settings), 8);
  const [activeCount, total] = await Promise.all([
    countVpnServers(env, { activeOnly: true }),
    countVpnServers(env),
  ]);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const servers = await listVpnServers(env, { activeOnly: false, limit: pageSize, offset: safePage * pageSize });
  const pricing = await loadVpnPricing(env);

  const header = t(lang, "admin_vpn_title", {
    active: activeCount,
    total,
    avail: "0",
    used: "0",
    today: "0",
  });

  const rows = [
    [
      { text: t(lang, "vpn_add_volume_server_btn"), callback_data: "adm:vpna:v" },
      { text: t(lang, "vpn_add_unlimited_server_btn"), callback_data: "adm:vpna:u" },
      { text: t(lang, "vpn_add_tunnel_server_btn"), callback_data: "adm:vpna:t" },
    ],
  ];
  if (!servers.length) {
    rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
    return renderView(env, chatId, sourceMsg, `${header}\n\n${t(lang, "vpn_no_servers")}`, kb(rows));
  }

  for (const s of servers) {
    const st = Number(s.is_active) === 1 ? "✅" : "🚫";
    const kind = isTunnelVpnServer(s)
      ? t(lang, "vpn_type_tunnel")
      : isUnlimitedVpnServer(s) ? t(lang, "vpn_type_unlimited") : t(lang, "vpn_type_volume");
    const priceTag = isTunnelVpnServer(s)
      ? t(lang, "vpn_tunnel_price_range", { one: fmtPrice(pricing.tunnel[1]), three: fmtPrice(pricing.tunnel[3]), currency: esc(currencyLabel(settings, lang)) })
      : isUnlimitedVpnServer(s)
        ? t(lang, "vpn_economy_price_range", { min: fmtPrice(pricing.economy[1][1]), max: fmtPrice(pricing.economy[3][3]), currency: esc(currencyLabel(settings, lang)) })
        : `${fmtPrice(s.price_per_gb || 0)}/GB + ${fmtPrice(s.price_per_day || 0)}/${t(lang, "duration_days_short")}`;
    rows.push([
      {
        text: `${st} ${kind} ${truncate(vpnServerTitle(s, lang), 18)} — ${priceTag}`,
        callback_data: `adm:vpns:${s.id}`,
      },
    ]);
  }

  const nav = paginationRow(safePage, totalPages, "adm:vpn:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
  return renderView(env, chatId, sourceMsg, header, kb(rows));
}

export async function showAdminVpnServerDetail(env, settings, chatId, lang, serverId, sourceMsg = null) {
  const s = await getVpnServer(env, serverId);
  if (!s) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "vpn_server_not_found"),
      kb([[{ text: t(lang, "back"), callback_data: "adm:vpn:0" }]])
    );
  }
  const cur = esc(currencyLabel(settings, lang));
  const pricing = await loadVpnPricing(env);
  const active = Number(s.is_active) === 1;
  const { minGb, maxGb, minDays, maxDays } = serverBounds(s);
  const serverTypeLabel = isTunnelVpnServer(s)
    ? t(lang, "vpn_type_tunnel")
    : isUnlimitedVpnServer(s) ? t(lang, "vpn_type_unlimited") : t(lang, "vpn_type_volume");
  const tunnelTariffs = `${t(lang, "vpn_month_unit", { months: 1 })}: ${fmtPrice(pricing.tunnel[1])} • ${t(lang, "vpn_month_unit", { months: 2 })}: ${fmtPrice(pricing.tunnel[2])} • ${t(lang, "vpn_month_unit", { months: 3 })}: ${fmtPrice(pricing.tunnel[3])} ${cur}`;
  const economyTariffs = `${t(lang, "vpn_economy_tariff_title", { currency: cur })}\n${economyTariffLines(lang, pricing)}`;
  const text = `${serverTypeLabel}
${t(lang, "admin_vpn_server_detail", {
    id: s.id,
    status: active ? t(lang, "active_label") : t(lang, "inactive_label"),
    flag: esc(s.flag || "🌐"),
    name_fa: esc(s.name_fa || "—"),
    name_en: esc(s.name_en || "—"),
    price_gb: isUnlimitedVpnServer(s) ? "—" : fmtPrice(s.price_per_gb || 0),
    price_day: isUnlimitedVpnServer(s) ? "—" : fmtPrice(s.price_per_day || 0),
    price_user_month: isTunnelVpnServer(s) ? tunnelTariffs : isUnlimitedVpnServer(s) ? economyTariffs : "—",
    base_price: isUnlimitedVpnServer(s) ? "—" : fmtPrice(s.base_price || 0),
    currency: cur,
    min_gb: isUnlimitedVpnServer(s) ? "—" : minGb,
    max_gb: isUnlimitedVpnServer(s) ? "—" : maxGb,
    min_days: isUnlimitedVpnServer(s) ? "—" : minDays,
    max_days: isUnlimitedVpnServer(s) ? "—" : maxDays,
    sort_order: s.sort_order ?? 0,
    desc: esc(truncate((lang === "en" ? s.description_en || s.description_fa : s.description_fa) || "—", 160)),
  })}`;

  const rows = [
    [
      { text: t(lang, "edit_name_fa"), callback_data: `adm:vpnse:${s.id}:nf` },
      { text: t(lang, "edit_name_en"), callback_data: `adm:vpnse:${s.id}:ne` },
    ],
    [
      { text: t(lang, "vpn_edit_flag"), callback_data: `adm:vpnse:${s.id}:fl` },
      { text: t(lang, "cat_edit_sort"), callback_data: `adm:vpnse:${s.id}:so` },
    ],
    [
      { text: t(lang, "edit_desc_fa"), callback_data: `adm:vpnse:${s.id}:df` },
      { text: t(lang, "edit_desc_en"), callback_data: `adm:vpnse:${s.id}:de` },
    ],
    ...(isUnlimitedVpnServer(s)
      ? []
      : [
          [
            { text: t(lang, "vpn_edit_price_gb"), callback_data: `adm:vpnse:${s.id}:pg` },
            { text: t(lang, "vpn_edit_price_day"), callback_data: `adm:vpnse:${s.id}:pd` },
          ],
          [
          { text: t(lang, "vpn_edit_min_gb"), callback_data: `adm:vpnse:${s.id}:ng` },
          { text: t(lang, "vpn_edit_max_gb"), callback_data: `adm:vpnse:${s.id}:xg` },
        ]]),
    ...(isUnlimitedVpnServer(s) ? [] : [[{ text: t(lang, "vpn_edit_base_price"), callback_data: `adm:vpnse:${s.id}:bp` }]]),
    ...(isUnlimitedVpnServer(s) ? [] : [[
      { text: t(lang, "vpn_edit_min_days"), callback_data: `adm:vpnse:${s.id}:nd` },
      { text: t(lang, "vpn_edit_max_days"), callback_data: `adm:vpnse:${s.id}:xd` },
    ]]),
    [
      {
        text: active ? t(lang, "toggle_deactivate") : t(lang, "toggle_activate"),
        callback_data: `adm:vpntog:${s.id}`,
      },
      { text: t(lang, "vpn_delete_server_btn"), callback_data: `adm:vpndel:${s.id}` },
    ],
    [{ text: t(lang, "back"), callback_data: "adm:vpn:0" }],
  ];
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

export async function handleVpnAdminCallback(env, settings, cb, lang, data, answerCb) {
  const from = cb.from;
  const chatId = cb.message.chat.id;
  const sourceMsg = cb.message;

  if (/^adm:(?:vpnp|vpnti|vpnte|vpnttog)/.test(data)) {
    await answerCb();
    return showAdminVpnServers(env, settings, chatId, lang, 0, sourceMsg);
  }

  if (data.startsWith("adm:vpn:")) {
    await answerCb();
    return showAdminVpnServers(env, settings, chatId, lang, parsePage(data.slice("adm:vpn:".length)), sourceMsg);
  }

  if (["adm:vpna", "adm:vpna:v", "adm:vpna:u", "adm:vpna:t"].includes(data)) {
    await answerCb();
    const serverType = data.endsWith(":t") ? "tunnel" : data.endsWith(":u") ? "unlimited" : "volume";
    await setState(env, from.id, "vpn_add_server", 0, { serverType });
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, serverType === "tunnel" ? "vpn_add_tunnel_step_fa" : serverType === "unlimited" ? "vpn_add_unlimited_step_fa" : "vpn_add_volume_step_fa"),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data.startsWith("adm:vpns:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:vpns:".length));
    if (!id) return showAdminVpnServers(env, settings, chatId, lang, 0, sourceMsg);
    return showAdminVpnServerDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:vpnse:")) {
    await answerCb();
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    const fCode = parts[3];
    const spec = VPN_FIELD_MAP[fCode];
    if (!id || !spec) return showAdminVpnServers(env, settings, chatId, lang, 0, sourceMsg);
    await setState(env, from.id, "vpn_edit_server", 0, { serverId: id, fieldCode: fCode });
    const promptKey =
      spec.kind === "flag"
        ? "vpn_edit_flag_prompt"
        : spec.kind === "gb"
          ? "vpn_edit_gb_prompt"
          : spec.kind === "days"
            ? "vpn_edit_days_prompt"
            : spec.kind === "price"
              ? "edit_field_prompt_num"
              : spec.kind === "sort"
                ? "cat_edit_sort_prompt"
                : spec.kind === "required"
                  ? "edit_field_prompt_required"
                  : "edit_field_prompt_text";
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, promptKey, { label: t(lang, spec.labelKey) }),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data.startsWith("adm:vpntog:")) {
    const id = parsePositiveId(data.slice("adm:vpntog:".length));
    if (!id) {
      await answerCb();
      return;
    }
    await toggleVpnServerActive(env, id);
    await answerCb(t(lang, "vpn_server_updated", { id }));
    return showAdminVpnServerDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:vpndel:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:vpndel:".length));
    const s = id ? await getVpnServer(env, id) : null;
    if (!s) return showAdminVpnServers(env, settings, chatId, lang, 0, sourceMsg);
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "vpn_delete_confirm", { id: s.id, name: esc(vpnServerTitle(s, lang)) }),
      kb([
        [{ text: t(lang, "yes_confirm"), callback_data: `adm:vpndelc:${s.id}` }],
        [{ text: t(lang, "cancel"), callback_data: `adm:vpns:${s.id}` }],
      ])
    );
  }

  if (data.startsWith("adm:vpndelc:")) {
    const id = parsePositiveId(data.slice("adm:vpndelc:".length));
    if (!id) {
      await answerCb();
      return;
    }
    const res = await deleteVpnServerSafe(env, id);
    if (!res.ok) {
      if (res.reason === "has_orders") {
        await answerCb(t(lang, "vpn_has_orders", { count: res.count }), true);
        return showAdminVpnServerDetail(env, settings, chatId, lang, id, sourceMsg);
      }
      await answerCb(t(lang, "vpn_server_not_found"), true);
    } else {
      await answerCb(t(lang, "vpn_deleted", { id }));
    }
    return showAdminVpnServers(env, settings, chatId, lang, 0, sourceMsg);
  }

  return null;
}

export async function handleVpnAdminStateMessage(env, settings, msg, lang) {
  const from = msg.from;
  const chatId = msg.chat.id;
  const stateRow = await getState(env, from.id);
  if (!stateRow) return false;
  if (stateRow.state !== "vpn_add_server" && stateRow.state !== "vpn_edit_server") return false;

  const text = (msg.text || "").trim();
  if (parseCommand(text)?.cmd === "/cancel") {
    await clearState(env, from.id);
    const counters = await getAdminCounters(env);
    await sendMessage(env, chatId, t(lang, "cancelled"), adminMenuKeyboard(lang, counters));
    return true;
  }

  // ---- Add VPN Server (volume or unlimited type selected from the admin panel) ----
  if (stateRow.state === "vpn_add_server") {
    const d = stateRow.data || {};
    if (stateRow.step === 0) {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      await setState(env, from.id, "vpn_add_server", 1, {
        name_fa: truncate(text, 80),
        serverType: ["unlimited", "tunnel"].includes(d.serverType) ? d.serverType : "volume",
      });
      await sendMessage(
        env,
        chatId,
        t(lang, "vpn_add_step_en"),
        kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
      );
      return true;
    }
    if (stateRow.step === 1) {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      const nameEn = text === "-" ? d.name_fa : truncate(text, 80);
      if (d.serverType === "tunnel" || d.serverType === "unlimited") {
        const newId = await createVpnServer(env, {
          name_fa: d.name_fa,
          name_en: nameEn,
          server_type: d.serverType,
        });
        await clearState(env, from.id);
        await sendMessage(env, chatId, t(lang, "vpn_server_added", { id: newId, name: esc(lang === "en" ? nameEn : d.name_fa) }));
        await showAdminVpnServerDetail(env, settings, chatId, lang, newId, null);
        return true;
      }
      const configuredPricing = await loadVpnPricing(env);
      const fixedVolumePrice = volumeRetailPriceForServer({ server_type: "volume", name_fa: d.name_fa, name_en: nameEn }, configuredPricing.volume);
      if (fixedVolumePrice !== null) {
        const newId = await createVpnServer(env, {
          name_fa: d.name_fa,
          name_en: nameEn,
          server_type: "volume",
          price_per_gb: fixedVolumePrice,
          price_per_day: 0,
        });
        await clearState(env, from.id);
        await sendMessage(env, chatId, t(lang, "vpn_server_added", { id: newId, name: esc(lang === "en" ? nameEn : d.name_fa) }));
        await showAdminVpnServerDetail(env, settings, chatId, lang, newId, null);
        return true;
      }
      await setState(env, from.id, "vpn_add_server", 2, { ...d, name_en: nameEn });
      await sendMessage(
        env,
        chatId,
        t(lang, d.serverType === "unlimited" ? "vpn_add_unlimited_step_price" : "vpn_add_volume_step_price", { currency: esc(currencyLabel(settings, lang)) }),
        kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
      );
      return true;
    }
    const price = parseStrictInt(text, { min: 0, max: 1_000_000_000_000 });
    if (price === null) {
      await sendMessage(env, chatId, t(lang, "invalid_number"));
      return true;
    }
    if (stateRow.step === 2 && d.serverType === "volume") {
      await setState(env, from.id, "vpn_add_server", 3, { ...d, price_per_gb: price });
      await sendMessage(env, chatId,
        t(lang, "vpn_add_volume_step_day_price", { currency: esc(currencyLabel(settings, lang)) }),
        kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]]));
      return true;
    }
    const volume = d.serverType === "volume";
    const newId = await createVpnServer(env, {
      name_fa: d.name_fa,
      name_en: d.name_en,
      server_type: d.serverType,
      price_per_gb: volume ? d.price_per_gb : 0,
      price_per_day: volume ? price : 0,
      price_per_user_month: d.serverType === "unlimited" ? price : 0,
    });
    await clearState(env, from.id);
    await sendMessage(
      env,
      chatId,
      t(lang, "vpn_server_added", { id: newId, name: esc(lang === "en" ? d.name_en : d.name_fa) })
    );
    await showAdminVpnServerDetail(env, settings, chatId, lang, newId, null);
    return true;
  }

  // ---- Edit VPN Server Field ----
  if (stateRow.state === "vpn_edit_server") {
    const { serverId, fieldCode } = stateRow.data || {};
    const spec = VPN_FIELD_MAP[fieldCode];
    const current = serverId ? await getVpnServer(env, serverId) : null;
    if (!current || !spec) {
      await clearState(env, from.id);
      return true;
    }

    let newVal;
    if (spec.kind === "price") {
      const n = parseStrictInt(text, { min: 0, max: 1_000_000_000_000 });
      if (n === null) {
        await sendMessage(env, chatId, t(lang, "invalid_number"));
        return true;
      }
      newVal = n;
    } else if (spec.kind === "gb") {
      const n = parseStrictInt(text, { min: VPN_MIN_GB, max: VPN_MAX_GB });
      if (n === null) {
        await sendMessage(env, chatId, t(lang, "vpn_invalid_gb", { min: VPN_MIN_GB, max: VPN_MAX_GB }));
        return true;
      }
      newVal = n;
    } else if (spec.kind === "days") {
      const n = parseStrictInt(text, { min: VPN_MIN_DAYS, max: VPN_MAX_DAYS });
      if (n === null) {
        await sendMessage(env, chatId, t(lang, "vpn_invalid_days", { min: VPN_MIN_DAYS, max: VPN_MAX_DAYS }));
        return true;
      }
      newVal = n;
    } else if (spec.kind === "sort") {
      const n = parseStrictInt(text, { min: 0, max: 9999 });
      if (n === null) {
        await sendMessage(env, chatId, t(lang, "invalid_number"));
        return true;
      }
      newVal = n;
    } else if (spec.kind === "flag") {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      newVal = text === "-" ? "🌐" : truncate(text, 8);
    } else if (spec.kind === "required") {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      newVal = truncate(text, 80);
    } else {
      newVal = text === "-" ? "" : truncate(text, 1000);
    }

    await updateVpnServerField(env, serverId, spec.col, newVal);
    if (spec.col === "min_gb" && newVal > (current.max_gb || VPN_MAX_GB)) {
      await updateVpnServerField(env, serverId, "max_gb", newVal);
    } else if (spec.col === "max_gb" && newVal < (current.min_gb || VPN_MIN_GB)) {
      await updateVpnServerField(env, serverId, "min_gb", newVal);
    } else if (spec.col === "min_days" && newVal > (current.max_days || VPN_MAX_DAYS)) {
      await updateVpnServerField(env, serverId, "max_days", newVal);
    } else if (spec.col === "max_days" && newVal < (current.min_days || VPN_MIN_DAYS)) {
      await updateVpnServerField(env, serverId, "min_days", newVal);
    }

    await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, "vpn_server_updated", { id: serverId }));
    await showAdminVpnServerDetail(env, settings, chatId, lang, serverId, null);
    return true;
  }

  return false;
}
