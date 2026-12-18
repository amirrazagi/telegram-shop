// Inline keyboard builders (all callback_data strictly < 64 bytes)

import { t } from "./i18n.js";
import { isAdmin } from "./utils.js";

export function kb(rows) {
  return { reply_markup: { inline_keyboard: rows } };
}

export function paginationRow(page, totalPages, prefix) {
  if (totalPages <= 1) return null;
  const row = [];
  if (page > 0) row.push({ text: "⬅️", callback_data: `${prefix}${page - 1}` });
  row.push({ text: `${page + 1} / ${totalPages}`, callback_data: "noop" });
  if (page < totalPages - 1) row.push({ text: "➡️", callback_data: `${prefix}${page + 1}` });
  return row;
}

export function langKeyboard() {
  return kb([
    [
      { text: "🇮🇷 فارسی", callback_data: "lang:fa" },
      { text: "🇬🇧 English", callback_data: "lang:en" },
    ],
  ]);
}

export function mainMenuKeyboard(env, settings, lang, userId) {
  const rows = [];
  const miniAppUrl = String(env?.MINI_APP_URL || "");
  if (settings.vpn_enabled !== "0") {
    rows.push([{ text: t(lang, "vpn_menu_btn"), callback_data: "menu:vpn" }]);
  }
  if (/^https:\/\//i.test(miniAppUrl)) {
    rows.push([{ text: t(lang, "miniapp_open"), web_app: { url: miniAppUrl } }]);
  }

  const row2 = [{ text: t(lang, "profile"), callback_data: "menu:profile" }];
  if (settings.wallet_enabled === "1") {
    row2.push({ text: t(lang, "wallet"), callback_data: "menu:wallet" });
  }
  rows.push(row2);

  const row3 = [{ text: t(lang, "my_orders"), callback_data: "menu:orders" }];
  if (settings.referral_enabled === "1") {
    row3.push({ text: t(lang, "referral_btn"), callback_data: "menu:ref" });
  }
  rows.push(row3);
  rows.push([{ text: t(lang, "testimonials_menu_btn"), callback_data: "menu:reviews" }]);

  rows.push([
    { text: t(lang, "support"), callback_data: "menu:support" },
    { text: t(lang, "about"), callback_data: "menu:about" },
  ]);
  rows.push([
    { text: t(lang, "help"), callback_data: "menu:help" },
    { text: "🌐 FA | EN", callback_data: "menu:lang" },
  ]);

  if (isAdmin(userId, env)) {
    rows.push([{ text: t(lang, "admin_panel"), callback_data: "menu:admin" }]);
  }
  return kb(rows);
}

export function backKeyboard(lang, target = "menu:main") {
  return kb([[{ text: t(lang, "back"), callback_data: target }]]);
}

export function adminMenuKeyboard(lang, counters = { pendingOrders: 0, pendingTopups: 0 }) {
  return kb([
    [{ text: t(lang, "admin_stats"), callback_data: "adm:stats" }],
    [{ text: t(lang, "admin_price_management_btn"), callback_data: "adm:prices" }],
    [{ text: t(lang, "admin_testimonials_btn"), callback_data: "adm:reviews" }],
    [{ text: t(lang, "admin_vpn_btn"), callback_data: "adm:vpn:0" }],
    [
      { text: t(lang, "vpn_add_volume_server_btn"), callback_data: "adm:vpna:v" },
      { text: t(lang, "vpn_add_unlimited_server_btn"), callback_data: "adm:vpna:t" },
    ],
    [{ text: t(lang, "admin_orders", { pending: counters.pendingOrders }), callback_data: "adm:ords:a:0" }],
    [{ text: t(lang, "admin_topups", { pending: counters.pendingTopups }), callback_data: "adm:tops:p:0" }],
    [{ text: t(lang, "admin_archive_btn"), callback_data: "adm:arc" }],
    [{ text: t(lang, "admin_users"), callback_data: "adm:usrs:0" }],
    [
      { text: t(lang, "admin_settings"), callback_data: "adm:set" },
      { text: t(lang, "admin_broadcast"), callback_data: "adm:bc" },
    ],
    [{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }],
  ]);
}
