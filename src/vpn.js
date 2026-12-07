// VPN section: custom volume (1..1000 GB) & duration (1..30 days) paid plans
// + Auto-synced "Get Test Server" list (automatically mirrors every active server from Buy VPN)
//   delivering ONLY admin-uploaded one-time links from memory (`vpn_test_links`: server-dedicated first,
//   then automatic fallback to the shared test pool `server_id IS NULL`), 1 test/server/day per user.

import { t } from "./i18n.js";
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
// BUYER-FACING VPN & AUTO-SYNCED TEST SERVER VIEWS
// ============================================================

export async function showVpnHome(env, settings, chatId, lang, _userId = null, sourceMsg = null) {
  if (settings.vpn_enabled === "0") {
    return renderView(env, chatId, sourceMsg, t(lang, "vpn_disabled"), backKeyboard(lang));
  }
  const servers = await listVpnServers(env, { activeOnly: true, limit: 30, offset: 0 });
  const testEnabled = settings.vpn_test_enabled !== "0";
  const cur = currencyLabel(settings, lang);
  const rows = [];

  for (const s of servers) {
    rows.push([
      {
        text: `${truncate(vpnServerTitle(s, lang), 24)} — ${fmtPrice(s.price_per_gb || 0)} ${cur}/GB`,
        callback_data: `vpn:s:${s.id}`,
      },
    ]);
  }

  if (testEnabled) {
    rows.push([{ text: t(lang, "vpn_direct_test_btn"), callback_data: "vpn:tests" }]);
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
export async function showVpnTestHub(env, settings, chatId, lang, userId, sourceMsg = null) {
  if (settings.vpn_enabled === "0") {
    return renderView(env, chatId, sourceMsg, t(lang, "vpn_disabled"), backKeyboard(lang));
  }
  if (settings.vpn_test_enabled === "0") {
    return renderView(env, chatId, sourceMsg, t(lang, "vpn_test_disabled_toast"), backKeyboard(lang));
  }

  const today = iranDateKey();
  const [servers, sharedAvail] = await Promise.all([
    listVpnServers(env, { activeOnly: true, userId, dateKey: today, limit: 30, offset: 0 }),
    countVpnTestLinks(env, { serverId: 0, used: false }),
  ]);

  const rows = [];
  if (!servers.length) {
    if (sharedAvail > 0) {
      rows.push([{ text: t(lang, "vpn_get_test_btn", { count: fmtPrice(sharedAvail) }), callback_data: "vpn:test:0" }]);
      rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);
      return renderView(env, chatId, sourceMsg, t(lang, "vpn_tests_hub_title"), kb(rows));
    }
    rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);
    return renderView(
      env,
      chatId,
      sourceMsg,
      `${t(lang, "vpn_tests_hub_title")}\n\n${t(lang, "vpn_test_pool_empty")}`,
      kb(rows)
    );
  }

  for (const s of servers) {
    const effectiveAvail = (s.dedicated_tests || 0) + sharedAvail;
    const claimed = Number(s.claimed_today) === 1;
    const tag = claimed
      ? t(lang, "vpn_test_tag_claimed")
      : effectiveAvail > 0
        ? t(lang, "vpn_test_tag_avail", { count: fmtPrice(effectiveAvail) })
        : t(lang, "vpn_test_tag_empty");
    rows.push([
      {
        text: `${truncate(vpnServerTitle(s, lang), 22)} — ${tag}`,
        callback_data: `vpn:test:${s.id}`,
      },
    ]);
  }

  rows.push([{ text: t(lang, "vpn_menu_btn"), callback_data: "menu:vpn" }]);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);
  return renderView(env, chatId, sourceMsg, t(lang, "vpn_tests_hub_title"), kb(rows));
}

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
  const desc = lang === "en" ? s.description_en || s.description_fa || "" : s.description_fa || s.description_en || "";
  const lines = [
    `<b>${esc(vpnServerTitle(s, lang))}</b>`,
    ...(desc ? ["", esc(desc)] : []),
    "",
    ...buildPriceLines(s, settings, lang),
    t(lang, "vpn_range_gb_line", { min: minGb, max: maxGb }),
    t(lang, "vpn_range_days_line", { min: minDays, max: maxDays }),
  ];

  const rows = [[{ text: t(lang, "vpn_buy_btn"), callback_data: `vpn:gb:${s.id}` }]];

  if (settings.vpn_test_enabled !== "0") {
    const sharedAvail = await countVpnTestLinks(env, { serverId: 0, used: false });
    const effectiveAvail = (s.dedicated_tests || 0) + sharedAvail;
    const today = iranDateKey();
    const claimedRow = userId
      ? await env.DB?.prepare(
          "SELECT id FROM vpn_test_links WHERE used_by = ? AND used_date = ? AND COALESCE(claimed_server_id, 0) = ? LIMIT 1"
        )
          .bind(userId, today, s.id)
          .first()
      : null;
    const label = claimedRow
      ? t(lang, "vpn_get_test_claimed_btn")
      : effectiveAvail > 0
        ? t(lang, "vpn_get_test_btn", { count: fmtPrice(effectiveAvail) })
        : t(lang, "vpn_get_test_empty_btn");
    lines.push(t(lang, "vpn_test_avail_line", { count: fmtPrice(effectiveAvail) }));
    rows.push([{ text: label, callback_data: `vpn:test:${s.id}` }]);
  }

  rows.push([{ text: t(lang, "back"), callback_data: "menu:vpn" }]);
  return renderView(env, chatId, sourceMsg, lines.join("\n"), kb(rows));
}

export async function showVpnGbPicker(env, settings, chatId, lang, serverId, sourceMsg = null) {
  const s = await getVpnServer(env, serverId);
  if (!s || Number(s.is_active) !== 1) return showVpnHome(env, settings, chatId, lang, null, sourceMsg);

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
  if (!s || Number(s.is_active) !== 1) return showVpnHome(env, settings, chatId, lang, null, sourceMsg);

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
  if (!s || Number(s.is_active) !== 1) return showVpnHome(env, settings, chatId, lang, userRow?.id, sourceMsg);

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

async function handleClaimVpnTest(env, settings, chatId, lang, from, serverId, answerCb) {
  if (settings.vpn_enabled === "0") {
    await answerCb(t(lang, "vpn_disabled"), true);
    return;
  }
  if (settings.vpn_test_enabled === "0") {
    await answerCb(t(lang, "vpn_test_disabled_toast"), true);
    return;
  }

  const res = await claimVpnTestLink(env, { serverId, userId: from.id, dateKey: iranDateKey() });
  if (!res.ok) {
    if (res.reason === "already_claimed_today") {
      await answerCb(t(lang, "vpn_test_already_today"), true);
      return;
    }
    if (res.reason === "not_found") {
      await answerCb(t(lang, "vpn_server_not_found"), true);
      return;
    }
    await answerCb(t(lang, "vpn_test_pool_empty"), true);
    return;
  }

  await answerCb(t(lang, "vpn_test_delivered_toast"));

  const infoRaw =
    lang === "en"
      ? (settings.vpn_test_info_en || settings.vpn_test_info_fa || "").trim()
      : (settings.vpn_test_info_fa || settings.vpn_test_info_en || "").trim();
  const infoBlock = infoRaw ? `\n\nℹ️ ${esc(infoRaw)}` : "";
  const serverLine = res.server
    ? `${t(lang, "vpn_test_server_line", { server: esc(vpnServerTitle(res.server, lang)) })}\n`
    : "";
  const text = t(lang, "vpn_test_delivered_msg", {
    server_line: serverLine,
    link: esc(res.link),
    info: infoBlock,
  });

  const btnRows = [];
  if (res.server) {
    btnRows.push([{ text: t(lang, "vpn_buy_btn"), callback_data: `vpn:gb:${res.server.id}` }]);
  }
  btnRows.push([{ text: t(lang, "vpn_direct_test_btn"), callback_data: "vpn:tests" }]);
  btnRows.push([{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }]);

  await sendMessage(env, chatId, text, kb(btnRows));

  // Alert admins when effective pool for this server (or the shared pool) hits 0
  if (res.remaining === 0) {
    const addTarget = res.fromShared || !res.server ? "adm:vpnpadd:0" : `adm:vpnpadd:${res.server.id}`;
    for (const aid of getAdminIds(env)) {
      const aLang = await getUserLangById(env, aid, "fa");
      const msg = res.fromShared || !res.server
        ? t(aLang, "vpn_pool_depleted_admin")
        : t(aLang, "vpn_pool_depleted_server_admin", {
            server: esc(vpnServerTitle(res.server, aLang)),
            id: res.server.id,
          });
      await notifyUser(env, aid, msg, kb([[{ text: t(aLang, "vpn_add_links_btn"), callback_data: addTarget }]]));
    }
  }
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
  answerCb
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
    result = await placeVpnOrder(env, { userId: from.id, serverId, gb, days, paymentMethod, nonce });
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
      return showVpnGbPicker(env, settings, chatId, lang, serverId, sourceMsg);
    }
    if (result.reason === "invalid_days") {
      await answerCb(t(lang, "vpn_invalid_days", { min: result.minDays, max: result.maxDays }), true);
      return showVpnDaysPicker(env, settings, chatId, lang, serverId, gb, sourceMsg);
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
            callback_data: `vpnb:${serverId}:${gb}:${days}:m:${randomNonce(4)}`,
          },
        ]);
      }
      rows.push([{ text: t(lang, "back"), callback_data: `vpn:cfm:${serverId}:${gb}:${days}` }]);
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

  const label = `${vpnServerTitle(result.server, lang)} (${result.gb} GB • ${t(lang, "duration_days_unit", { days: result.days })})`;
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
          price: fmtPrice(result.totalPrice),
          currency: cur,
        });

  await renderView(
    env,
    chatId,
    sourceMsg,
    userMsg,
    kb([
      [{ text: t(lang, "my_orders"), callback_data: "menu:orders" }],
      [{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }],
    ])
  );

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

    const extraSpecs = `\n${t(aLang, "vpn_order_gb_line", { gb: result.gb })}\n${t(aLang, "product_duration_line", { days: result.days })}`;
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

  if (data.startsWith("vpn:test:")) {
    const raw = data.slice("vpn:test:".length);
    const sid = raw === "0" ? 0 : parsePositiveId(raw);
    if (sid === null) {
      await answerCb();
      return showVpnTestHub(env, settings, chatId, lang, from.id, sourceMsg);
    }
    return handleClaimVpnTest(env, settings, chatId, lang, from, sid, answerCb);
  }

  if (data.startsWith("vpnb:")) {
    const parts = data.split(":");
    const sid = parsePositiveId(parts[1]);
    const gb = parseStrictInt(parts[2], { min: VPN_MIN_GB, max: VPN_MAX_GB });
    const days = parseStrictInt(parts[3], { min: VPN_MIN_DAYS, max: VPN_MAX_DAYS });
    const methodCode = parts[4];
    const nonce = parts[5] || null;
    if (!sid || !gb || !days || (methodCode !== "w" && methodCode !== "m")) {
      await answerCb();
      return renderView(env, chatId, sourceMsg, t(lang, "unknown_action"), backKeyboard(lang, "menu:vpn"));
    }
    return handleVpnBuyConfirm(env, settings, chatId, lang, from, sid, gb, days, methodCode, nonce, sourceMsg, answerCb);
  }

  await answerCb();

  if (data === "menu:vpn") {
    return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
  }
  // Both `vpn:tests` and legacy cached `vpn:test` button open the auto-synced server test list
  if (data === "vpn:tests" || data === "vpn:test") {
    return showVpnTestHub(env, settings, chatId, lang, from.id, sourceMsg);
  }
  if (data.startsWith("vpn:s:")) {
    const sid = parsePositiveId(data.slice("vpn:s:".length));
    if (!sid) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
    return showVpnServer(env, settings, chatId, lang, from.id, sid, sourceMsg);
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
      t(lang, "vpn_custom_days_prompt", { server: esc(vpnServerTitle(s, lang)), gb, min: minDays, max: maxDays }),
      kb([[{ text: t(lang, "cancel"), callback_data: `vpn:day:${s.id}:${gb}` }]])
    );
  }
  if (data.startsWith("vpn:cfm:")) {
    const parts = data.split(":");
    const sid = parsePositiveId(parts[2]);
    const gb = parseStrictInt(parts[3], { min: VPN_MIN_GB, max: VPN_MAX_GB });
    const days = parseStrictInt(parts[4], { min: VPN_MIN_DAYS, max: VPN_MAX_DAYS });
    if (!sid || !gb || !days) return showVpnHome(env, settings, chatId, lang, from.id, sourceMsg);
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

  const gb = Math.max(minGb, Math.min(maxGb, Number(stateRow.data?.gb) || minGb));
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
  const [stats, total] = await Promise.all([getVpnPoolStats(env, { dateKey: iranDateKey() }), countVpnServers(env)]);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const servers = await listVpnServers(env, { activeOnly: false, limit: pageSize, offset: safePage * pageSize });

  const header = t(lang, "admin_vpn_title", {
    active: stats.serversActive,
    total: stats.serversTotal,
    avail: fmtPrice(stats.availableTests),
    used: fmtPrice(stats.usedTests),
    today: fmtPrice(stats.usedToday),
  });

  const rows = [
    [{ text: t(lang, "vpn_manage_pool_btn", { count: fmtPrice(stats.availableTests) }), callback_data: "adm:vpnp:0:0" }],
    [{ text: t(lang, "vpn_add_server_btn"), callback_data: "adm:vpna" }],
  ];
  if (!servers.length) {
    rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
    return renderView(env, chatId, sourceMsg, `${header}\n\n${t(lang, "vpn_no_servers")}`, kb(rows));
  }

  for (const s of servers) {
    const st = Number(s.is_active) === 1 ? "✅" : "🚫";
    const ded = s.dedicated_tests || 0;
    const tag = ded > 0 ? ` | 🧪${ded}` : "";
    rows.push([
      {
        text: `${st} ${truncate(vpnServerTitle(s, lang), 22)} — ${fmtPrice(s.price_per_gb || 0)}/G${tag}`,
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
  const sharedAvail = await countVpnTestLinks(env, { serverId: 0, used: false });
  const cur = esc(currencyLabel(settings, lang));
  const active = Number(s.is_active) === 1;
  const { minGb, maxGb, minDays, maxDays } = serverBounds(s);
  const text = t(lang, "admin_vpn_server_detail", {
    id: s.id,
    status: active ? t(lang, "active_label") : t(lang, "inactive_label"),
    flag: esc(s.flag || "🌐"),
    name_fa: esc(s.name_fa || "—"),
    name_en: esc(s.name_en || "—"),
    price_gb: fmtPrice(s.price_per_gb || 0),
    price_day: fmtPrice(s.price_per_day || 0),
    base_price: fmtPrice(s.base_price || 0),
    currency: cur,
    min_gb: minGb,
    max_gb: maxGb,
    min_days: minDays,
    max_days: maxDays,
    ded_avail: fmtPrice(s.dedicated_tests || 0),
    shared_avail: fmtPrice(sharedAvail),
    sort_order: s.sort_order ?? 0,
    desc: esc(truncate((lang === "en" ? s.description_en || s.description_fa : s.description_fa) || "—", 160)),
  });

  const rows = [
    [
      {
        text: t(lang, "vpn_server_pool_btn", { count: fmtPrice(s.dedicated_tests || 0) }),
        callback_data: `adm:vpnp:${s.id}:0`,
      },
    ],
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
    [
      { text: t(lang, "vpn_edit_price_gb"), callback_data: `adm:vpnse:${s.id}:pg` },
      { text: t(lang, "vpn_edit_price_day"), callback_data: `adm:vpnse:${s.id}:pd` },
    ],
    [{ text: t(lang, "vpn_edit_base_price"), callback_data: `adm:vpnse:${s.id}:bp` }],
    [
      { text: t(lang, "vpn_edit_min_gb"), callback_data: `adm:vpnse:${s.id}:ng` },
      { text: t(lang, "vpn_edit_max_gb"), callback_data: `adm:vpnse:${s.id}:xg` },
    ],
    [
      { text: t(lang, "vpn_edit_min_days"), callback_data: `adm:vpnse:${s.id}:nd` },
      { text: t(lang, "vpn_edit_max_days"), callback_data: `adm:vpnse:${s.id}:xd` },
    ],
    [
      {
        text: active ? t(lang, "toggle_deactivate") : t(lang, "toggle_activate"),
        callback_data: `adm:vpntog:${s.id}`,
      },
      { text: t(lang, "delete_product_btn"), callback_data: `adm:vpndel:${s.id}` },
    ],
    [{ text: t(lang, "back"), callback_data: "adm:vpn:0" }],
  ];
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

export async function showAdminVpnPool(env, settings, chatId, lang, serverId = 0, page = 0, sourceMsg = null) {
  const sid = serverId > 0 ? Number(serverId) : 0;
  const server = sid > 0 ? await getVpnServer(env, sid) : null;
  if (sid > 0 && !server) return showAdminVpnPool(env, settings, chatId, lang, 0, 0, sourceMsg);

  const pageSize = Math.max(getPageSize(settings), 6);
  const [stats, allServers] = await Promise.all([
    getVpnPoolStats(env, { serverId: sid > 0 ? sid : null, dateKey: iranDateKey() }),
    listVpnServers(env, { activeOnly: false, limit: 20, offset: 0 }),
  ]);
  const bucketCount = sid > 0 ? stats.dedicatedTests : stats.sharedTests;
  const totalPages = Math.max(1, Math.ceil(bucketCount / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const items = await listVpnTestLinks(env, { serverId: sid, used: false, limit: pageSize, offset: safePage * pageSize });
  const testOn = settings.vpn_test_enabled !== "0";

  const infoPreview = truncate(
    (lang === "en" ? settings.vpn_test_info_en || settings.vpn_test_info_fa : settings.vpn_test_info_fa) || "—",
    120
  );
  const header =
    sid > 0
      ? t(lang, "admin_vpn_server_pool_title", {
          server: esc(vpnServerTitle(server, lang)),
          ded: fmtPrice(stats.dedicatedTests),
          shared: fmtPrice(stats.sharedTests),
          used: fmtPrice(stats.usedTests),
          today: fmtPrice(stats.usedToday),
        })
      : t(lang, "admin_vpn_pool_title", {
          status: testOn ? t(lang, "active_label") : t(lang, "inactive_label"),
          shared: fmtPrice(stats.sharedTests),
          ded: fmtPrice(stats.dedicatedTests),
          total: fmtPrice(stats.availableTests),
          used: fmtPrice(stats.usedTests),
          today: fmtPrice(stats.usedToday),
          info: esc(infoPreview),
        });

  const rows = [
    [
      {
        text: sid > 0 ? t(lang, "vpn_add_links_server_btn") : t(lang, "vpn_add_links_btn"),
        callback_data: `adm:vpnpadd:${sid}`,
      },
    ],
  ];

  let body = header;
  if (!items.length) {
    body += `\n\n${t(lang, sid > 0 ? "vpn_server_pool_empty_admin" : "vpn_pool_empty_admin")}`;
  } else {
    const previewLines = items.map((l) => `• <b>#${l.id}</b> <code>${esc(truncate(l.link, 55))}</code>`);
    body += `\n\n${previewLines.join("\n")}`;
    const delButtons = items.map((l) => ({
      text: `🗑 #${l.id}`,
      callback_data: `adm:vpnpd:${l.id}:${sid}:${safePage}`,
    }));
    rows.push(...chunkButtons(delButtons, 3));
  }

  const nav = paginationRow(safePage, totalPages, `adm:vpnp:${sid}:`);
  if (nav) rows.push(nav);

  // Quick switcher: Shared Pool vs per-server dedicated pools (auto-synced from Buy VPN!)
  if (allServers.length > 0 && sid === 0) {
    const chips = allServers.slice(0, 12).map((s) => ({
      text: `${truncate(vpnServerTitle(s, lang), 14)} (${s.dedicated_tests || 0})`,
      callback_data: `adm:vpnp:${s.id}:0`,
    }));
    rows.push(...chunkButtons(chips, 2));
  } else if (sid > 0) {
    rows.push([{ text: t(lang, "vpn_shared_pool_btn", { count: fmtPrice(stats.sharedTests) }), callback_data: "adm:vpnp:0:0" }]);
  }

  rows.push([
    { text: t(lang, "vpn_pool_logs_btn", { count: fmtPrice(stats.usedTests) }), callback_data: `adm:vpnpl:${sid}:0` },
  ]);
  if (sid === 0) {
    rows.push([
      { text: t(lang, "vpn_edit_test_info_fa"), callback_data: "adm:vpnti" },
      { text: t(lang, "vpn_edit_test_info_en"), callback_data: "adm:vpnte" },
    ]);
    rows.push([
      { text: t(lang, testOn ? "vpn_toggle_test_on" : "vpn_toggle_test_off"), callback_data: "adm:vpnttog" },
    ]);
  }
  if (bucketCount > 0) {
    rows.push([{ text: t(lang, "vpn_pool_clear_btn"), callback_data: `adm:vpnpc:${sid}` }]);
  }
  rows.push(
    sid > 0
      ? [
          { text: t(lang, "back"), callback_data: `adm:vpns:${sid}` },
          { text: t(lang, "admin_vpn_test_btn"), callback_data: "adm:vpnp:0:0" },
        ]
      : [
          { text: t(lang, "admin_vpn_btn"), callback_data: "adm:vpn:0" },
          { text: t(lang, "back"), callback_data: "menu:admin" },
        ]
  );

  return renderView(env, chatId, sourceMsg, body, kb(rows));
}

export async function showAdminVpnPoolLogs(env, settings, chatId, lang, serverId = 0, page = 0, sourceMsg = null) {
  const sid = serverId > 0 ? Number(serverId) : 0;
  const server = sid > 0 ? await getVpnServer(env, sid) : null;
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countVpnTestLinks(env, { serverId: sid > 0 ? sid : null, used: true });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const items = await listVpnTestLinks(env, { serverId: sid, used: true, limit: pageSize, offset: safePage * pageSize });

  const scopeLabel = server ? esc(vpnServerTitle(server, lang)) : t(lang, "filter_all");
  let body = t(lang, "admin_vpn_logs_title", { scope: scopeLabel, total: fmtPrice(total) });
  if (!items.length) {
    body += `\n\n${t(lang, "vpn_logs_empty")}`;
  } else {
    const lines = items.map((l) => {
      const sTitle =
        l.server_name_fa || l.server_name_en
          ? ` • ${esc((l.server_flag ? `${l.server_flag} ` : "") + (lang === "en" ? l.server_name_en || l.server_name_fa : l.server_name_fa || l.server_name_en))}`
          : "";
      return `• <b>#${l.id}</b>${sTitle} — ${userLink(l.used_by, l.first_name, l.username)} (<code>${l.used_by}</code>)\n  📅 <i>${esc(l.used_date || formatShortDate(l.used_at))}</i> • <code>${esc(truncate(l.link, 38))}</code>`;
    });
    body += `\n\n${lines.join("\n\n")}`;
  }

  const rows = [];
  const nav = paginationRow(safePage, totalPages, `adm:vpnpl:${sid}:`);
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: `adm:vpnp:${sid}:0` }]);
  return renderView(env, chatId, sourceMsg, body, kb(rows));
}

export async function handleVpnAdminCallback(env, settings, cb, lang, data, answerCb) {
  const from = cb.from;
  const chatId = cb.message.chat.id;
  const sourceMsg = cb.message;

  if (data.startsWith("adm:vpn:")) {
    await answerCb();
    return showAdminVpnServers(env, settings, chatId, lang, parsePage(data.slice("adm:vpn:".length)), sourceMsg);
  }

  if (data === "adm:vpna") {
    await answerCb();
    await setState(env, from.id, "vpn_add_server", 0, {});
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "vpn_add_step_fa"),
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

  // ---- Shared (sid=0) & Dedicated (sid>0) Test Link Pool ----
  if (data.startsWith("adm:vpnp:")) {
    await answerCb();
    const parts = data.split(":");
    // Backward-compatible with `adm:vpnp:<page>` (3 parts) and `adm:vpnp:<sid>:<page>` (4 parts)
    const sid = parts.length >= 4 ? parsePage(parts[2]) : 0;
    const page = parts.length >= 4 ? parsePage(parts[3]) : parsePage(parts[2]);
    return showAdminVpnPool(env, settings, chatId, lang, sid, page, sourceMsg);
  }

  if (data === "adm:vpnpadd" || data.startsWith("adm:vpnpadd:")) {
    await answerCb();
    const sid = data.startsWith("adm:vpnpadd:") ? parsePage(data.slice("adm:vpnpadd:".length)) : 0;
    const server = sid > 0 ? await getVpnServer(env, sid) : null;
    const targetSid = server ? server.id : 0;
    const avail = await countVpnTestLinks(env, { serverId: targetSid, used: false });
    await setState(env, from.id, "vpn_add_test_links", 0, { serverId: targetSid });
    const targetLabel = server ? esc(vpnServerTitle(server, lang)) : t(lang, "vpn_shared_pool_label");
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "vpn_add_links_prompt", { target: targetLabel, avail: fmtPrice(avail) }),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data.startsWith("adm:vpnpd:")) {
    const parts = data.split(":");
    const linkId = parsePositiveId(parts[2]);
    const sid = parts.length >= 5 ? parsePage(parts[3]) : 0;
    const page = parts.length >= 5 ? parsePage(parts[4]) : parsePage(parts[3]);
    if (linkId) {
      await deleteVpnTestLink(env, linkId);
      await answerCb(t(lang, "vpn_link_deleted"));
      return showAdminVpnPool(env, settings, chatId, lang, sid, page, sourceMsg);
    }
    await answerCb();
    return showAdminVpnPool(env, settings, chatId, lang, sid, 0, sourceMsg);
  }

  if (data.startsWith("adm:vpnpl:")) {
    await answerCb();
    const parts = data.split(":");
    const sid = parts.length >= 4 ? parsePage(parts[2]) : 0;
    const page = parts.length >= 4 ? parsePage(parts[3]) : parsePage(parts[2]);
    return showAdminVpnPoolLogs(env, settings, chatId, lang, sid, page, sourceMsg);
  }

  if (data === "adm:vpnttog") {
    const nextVal = settings.vpn_test_enabled === "0" ? "1" : "0";
    await setSetting(env, "vpn_test_enabled", nextVal);
    const fresh = await loadSettings(env);
    await answerCb(nextVal === "1" ? "✅" : "🚫");
    return showAdminVpnPool(env, fresh, chatId, lang, 0, 0, sourceMsg);
  }

  if (data === "adm:vpnti" || data === "adm:vpnte") {
    await answerCb();
    const key = data === "adm:vpnte" ? "vpn_test_info_en" : "vpn_test_info_fa";
    const labelKey = data === "adm:vpnte" ? "vpn_edit_test_info_en" : "vpn_edit_test_info_fa";
    await setState(env, from.id, "vpn_edit_test_info", 0, { key });
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "edit_field_prompt_text", { label: t(lang, labelKey) }),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data === "adm:vpnpc" || data.startsWith("adm:vpnpc:")) {
    await answerCb();
    const sid = data.startsWith("adm:vpnpc:") ? parsePage(data.slice("adm:vpnpc:".length)) : 0;
    const server = sid > 0 ? await getVpnServer(env, sid) : null;
    const targetSid = server ? server.id : 0;
    const avail = await countVpnTestLinks(env, { serverId: targetSid, used: false });
    const targetLabel = server ? esc(vpnServerTitle(server, lang)) : t(lang, "vpn_shared_pool_label");
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "vpn_pool_clear_confirm", { target: targetLabel, count: fmtPrice(avail) }),
      kb([
        [{ text: t(lang, "yes_confirm"), callback_data: `adm:vpnpcc:${targetSid}` }],
        [{ text: t(lang, "cancel"), callback_data: `adm:vpnp:${targetSid}:0` }],
      ])
    );
  }

  if (data === "adm:vpnpcc" || data.startsWith("adm:vpnpcc:")) {
    const sid = data.startsWith("adm:vpnpcc:") ? parsePage(data.slice("adm:vpnpcc:".length)) : 0;
    const removed = await clearUnusedVpnTestLinks(env, { serverId: sid });
    await answerCb(t(lang, "vpn_pool_cleared", { count: removed }), true);
    return showAdminVpnPool(env, settings, chatId, lang, sid, 0, sourceMsg);
  }

  return null;
}

export async function handleVpnAdminStateMessage(env, settings, msg, lang) {
  const from = msg.from;
  const chatId = msg.chat.id;
  const stateRow = await getState(env, from.id);
  if (!stateRow) return false;
  if (
    stateRow.state !== "vpn_add_server" &&
    stateRow.state !== "vpn_edit_server" &&
    stateRow.state !== "vpn_add_test_links" &&
    stateRow.state !== "vpn_edit_test_info"
  ) {
    return false;
  }

  const text = (msg.text || "").trim();
  if (parseCommand(text)?.cmd === "/cancel") {
    await clearState(env, from.id);
    const counters = await getAdminCounters(env);
    await sendMessage(env, chatId, t(lang, "cancelled"), adminMenuKeyboard(lang, counters));
    return true;
  }

  // ---- Add VPN Server (3 steps — auto-appears in BOTH Buy VPN & Get Test Server!) ----
  if (stateRow.state === "vpn_add_server") {
    const d = stateRow.data || {};
    if (stateRow.step === 0) {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      await setState(env, from.id, "vpn_add_server", 1, { name_fa: truncate(text, 80) });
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
      await setState(env, from.id, "vpn_add_server", 2, { ...d, name_en: nameEn });
      await sendMessage(
        env,
        chatId,
        t(lang, "vpn_add_step_price", { currency: esc(currencyLabel(settings, lang)) }),
        kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
      );
      return true;
    }
    const priceGb = parseStrictInt(text, { min: 0, max: 1_000_000_000_000 });
    if (priceGb === null) {
      await sendMessage(env, chatId, t(lang, "invalid_number"));
      return true;
    }
    const newId = await createVpnServer(env, { name_fa: d.name_fa, name_en: d.name_en, price_per_gb: priceGb });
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

  // ---- Bulk Add Test Links (Shared Pool sid=0 OR Dedicated Server sid>0) ----
  if (stateRow.state === "vpn_add_test_links") {
    if (!text) {
      await sendMessage(env, chatId, t(lang, "invalid_empty"));
      return true;
    }
    const sid = Number(stateRow.data?.serverId) || 0;
    const server = sid > 0 ? await getVpnServer(env, sid) : null;
    const targetSid = server ? server.id : 0;
    const res = await addVpnTestLinks(env, text, { serverId: targetSid });
    await clearState(env, from.id);
    const targetLabel = server ? esc(vpnServerTitle(server, lang)) : t(lang, "vpn_shared_pool_label");
    await sendMessage(
      env,
      chatId,
      t(lang, "vpn_links_added_summary", {
        target: targetLabel,
        added: fmtPrice(res.added),
        skipped: fmtPrice(res.skipped),
        avail: fmtPrice(res.available),
      }),
      kb([
        [{ text: t(lang, targetSid > 0 ? "vpn_add_links_server_btn" : "vpn_add_links_btn"), callback_data: `adm:vpnpadd:${targetSid}` }],
        [{ text: t(lang, "vpn_manage_pool_btn", { count: fmtPrice(res.available) }), callback_data: `adm:vpnp:${targetSid}:0` }],
        [{ text: t(lang, "back"), callback_data: targetSid > 0 ? `adm:vpns:${targetSid}` : "menu:admin" }],
      ])
    );
    return true;
  }

  // ---- Optional Global Test Info Note ----
  if (stateRow.state === "vpn_edit_test_info") {
    const key = stateRow.data?.key === "vpn_test_info_en" ? "vpn_test_info_en" : "vpn_test_info_fa";
    const val = text === "-" ? "" : truncate(text, 1000);
    await setSetting(env, key, val);
    await clearState(env, from.id);
    const fresh = await loadSettings(env);
    await showAdminVpnPool(env, fresh, chatId, lang, 0, 0, null);
    return true;
  }

  return false;
}
