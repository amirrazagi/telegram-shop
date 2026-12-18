// User-facing views and interactive flows (shop, orders, profile, referrals, wallet)

import { t } from "./i18n.js";
import { cardTransferDetails } from "./card-payment.js";
import { WELCOME_IMAGE_BYTES } from "./welcome-image.js";
import {
  MAX_ORDER_QTY,
  awardReferralCommission,
  clearState,
  countCategories,
  countProducts,
  countReferrals,
  countUserOrders,
  countUserTopups,
  countVpnServers,
  countTestimonials,
  listTestimonials,
  countWalletTransactions,
  createTopupRequest,
  attachOrderReceipt,
  getOrder,
  getCategory,
  getProduct,
  getState,
  getUser,
  getUserLangById,
  getUserProfileStats,
  listCategories,
  listProducts,
  listReferrals,
  listUserOrders,
  listUserTopups,
  listWalletTransactions,
  placeOrder,
  placeVpnOrder,
  setState,
} from "./db.js";
import { backKeyboard, kb, mainMenuKeyboard, paginationRow } from "./keyboards.js";
import { currencyLabel, getPageSize, shopName, supportHandle } from "./settings-schema.js";
import { getBotUsername, notifyUser, notifyUserPhoto, renderPhotoView, renderView, sendMessage } from "./telegram.js";
import {
  esc,
  extractPhotoFileId,
  fmtPrice,
  formatShortDate,
  getAdminIds,
  isAdmin,
  normalizeUsername,
  parseCommand,
  parsePresets,
  parseStrictInt,
  randomNonce,
  renderSafeTemplate,
  truncate,
  userLink,
} from "./utils.js";

export function productName(p, lang) {
  return lang === "en" ? p.name_en || p.name_fa || "—" : p.name_fa || p.name_en || "—";
}

export function statusLabel(lang, status) {
  return t(lang, `status_${status || "pending"}`);
}

export function payMethodLabel(lang, method) {
  return t(lang, method === "wallet" ? "pay_method_wallet" : "pay_method_manual");
}

export async function beginManualOrderCheckout(env, settings, chatId, lang, userId, sourceMsg, draft, productLabel, totalPrice) {
  await setState(env, userId, "order_receipt", 0, { draft: { ...draft, expectedTotalPrice: totalPrice } });
  const payment = cardTransferDetails(settings, lang, totalPrice);
  const rows = [...(payment.copyButtons || []), [{ text: t(lang, "cancel"), callback_data: "menu:main" }]];
  return renderView(
    env,
    chatId,
    sourceMsg,
    t(lang, "order_receipt_checkout_prompt", {
      product: esc(productLabel),
      price: fmtPrice(totalPrice),
      currency: esc(currencyLabel(settings, lang)),
      payment_details: payment.details,
    }),
    kb(rows)
  );
}

export function txTypeLabel(lang, type) {
  const key = `tx_${type}`;
  return t(lang, key);
}

// ---------------- Shared notifications ----------------

export async function sendReferralJoinedNotification(env, settings, refResult, newUserFrom) {
  if (!refResult) return;
  const rLang = refResult.referrerLang;
  const cur = esc(currencyLabel(settings, rLang));
  let msg = t(rLang, "referral_joined_notify", {
    name: userLink(newUserFrom.id, newUserFrom.first_name, newUserFrom.username),
  });
  if (refResult.bonus > 0) {
    msg += t(rLang, "referral_joined_bonus_line", {
      bonus: fmtPrice(refResult.bonus),
      balance: fmtPrice(refResult.newBalance),
      currency: cur,
    });
  }
  await notifyUser(env, refResult.referrerId, msg, kb([[{ text: t(rLang, "referral_btn"), callback_data: "menu:ref" }]]));
}

export async function sendReferralCommissionNotification(env, settings, commResult) {
  if (!commResult) return;
  const rLang = commResult.referrerLang;
  const cur = esc(currencyLabel(settings, rLang));
  const msg = t(rLang, "referral_commission_notify", {
    order_id: commResult.orderId,
    percent: commResult.percent,
    amount: fmtPrice(commResult.commission),
    balance: fmtPrice(commResult.balanceAfter),
    currency: cur,
  });
  await notifyUser(env, commResult.referrerId, msg, kb([[{ text: t(rLang, "wallet"), callback_data: "menu:wallet" }]]));
}

// ---------------- Main Menu & Info ----------------

export async function showMainMenu(env, settings, chatId, lang, from, sourceMsg = null, { isNew = false } = {}) {
  const rawName = from?.first_name || "";
  const rawShop = shopName(settings, lang);
  const customTpl = lang === "en" ? settings.welcome_en : settings.welcome_fa;

  let body;
  if (customTpl && customTpl.trim()) {
    body = renderSafeTemplate(customTpl, { name: rawName, shop: rawShop });
  } else {
    body = t(lang, isNew ? "welcome_new" : "welcome_back", {
      name: esc(rawName),
      shop: esc(rawShop),
    });
  }

  let text = `${body}\n\n${t(lang, "footer_hint")}`;
  if (settings.maintenance_mode === "1" && isAdmin(from?.id, env)) {
    text = `${t(lang, "maintenance_banner")}\n\n${text}`;
  }

  const menu = mainMenuKeyboard(env, settings, lang, from?.id);
  if (isNew) {
    return renderPhotoView(env, chatId, sourceMsg, WELCOME_IMAGE_BYTES, text, text, menu);
  }
  return renderView(env, chatId, sourceMsg, text, menu);
}

export async function showMaintenanceNotice(env, settings, chatId, lang, sourceMsg = null) {
  const custom = lang === "en" ? settings.maintenance_en : settings.maintenance_fa;
  const text = custom && custom.trim() ? esc(custom) : t(lang, "maintenance_notice");
  return renderView(env, chatId, sourceMsg, text);
}

export async function showTestimonials(env, settings, chatId, lang, page = 0, sourceMsg = null) {
  const total = await countTestimonials(env);
  if (!total) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "testimonials_gallery_empty"),
      backKeyboard(lang, "menu:main")
    );
  }
  const pageSize = 1;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const [testimonial] = await listTestimonials(env, { limit: 1, offset: safePage });
  if (!testimonial) return renderView(env, chatId, sourceMsg, t(lang, "testimonials_gallery_empty"), backKeyboard(lang, "menu:main"));

  const caption = `${t(lang, "testimonials_gallery_title")} (${safePage + 1}/${totalPages})${testimonial.caption ? `\n\n${esc(testimonial.caption)}` : ""}`;
  const rows = [];
  const nav = [];
  if (safePage > 0) nav.push({ text: t(lang, "testimonial_prev_btn"), callback_data: `reviews:p:${safePage - 1}` });
  if (safePage < totalPages - 1) nav.push({ text: t(lang, "testimonial_next_btn"), callback_data: `reviews:p:${safePage + 1}` });
  if (nav.length) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);
  const keyboard = kb(rows);
  return renderPhotoView(env, chatId, sourceMsg, testimonial.photo_file_id, caption, caption, keyboard);
}

export async function showAbout(env, settings, chatId, lang, sourceMsg = null) {
  const custom = lang === "en" ? settings.about_en : settings.about_fa;
  const rawShop = shopName(settings, lang);
  const rawSupport = supportHandle(settings);
  const text =
    custom && custom.trim()
      ? renderSafeTemplate(custom, { shop: rawShop, support: rawSupport })
      : t(lang, "about_text", { shop: esc(rawShop), support: esc(rawSupport) });
  return renderView(env, chatId, sourceMsg, text, backKeyboard(lang));
}

export async function showHelp(env, settings, chatId, lang, sourceMsg = null) {
  const custom = lang === "en" ? settings.help_en : settings.help_fa;
  const text = custom && custom.trim() ? esc(custom) : t(lang, "help_text");
  return renderView(env, chatId, sourceMsg, text, backKeyboard(lang));
}

export async function showSupport(env, settings, chatId, lang, sourceMsg = null) {
  const custom = lang === "en" ? settings.support_en : settings.support_fa;
  const rawSupport = supportHandle(settings);
  const text =
    custom && custom.trim()
      ? renderSafeTemplate(custom, { support: rawSupport })
      : t(lang, "support_text", { support: esc(rawSupport) });

  const uname = normalizeUsername(settings.support_username);
  const rows = [];
  if (uname) {
    rows.push([{ text: t(lang, "contact_admin"), url: `https://t.me/${uname}` }]);
  }
  rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

// ---------------- Shop & Orders ----------------

export function categoryName(c, lang) {
  if (!c) return "";
  return lang === "en" ? c.name_en || c.name_fa || "" : c.name_fa || c.name_en || "";
}

function productListRows(products, settings, lang) {
  const cur = currencyLabel(settings, lang);
  return products.map((p) => {
    const minQty = Math.max(1, Number(p.min_qty) || 1);
    const badge = p.stock < minQty ? "❌ " : "";
    const durTag =
      Number(p.duration_enabled) === 1
        ? ` (${t(lang, "duration_days_unit", { days: Math.max(1, Math.min(30, Number(p.duration_days) || 30)) })})`
        : "";
    return [
      {
        text: `${badge}${truncate(productName(p, lang) + durTag, 32)} — ${fmtPrice(p.price)} ${cur}`,
        callback_data: `prod:${p.id}`,
      },
    ];
  });
}

export async function showShop(env, settings, chatId, lang, page = 0, sourceMsg = null, { catPage = 0 } = {}) {
  const activeCatTotal = await countCategories(env, { activeOnly: true });
  if (activeCatTotal === 0) {
    return showShopAllProducts(env, settings, chatId, lang, page, sourceMsg, { flatMode: true });
  }

  const perPage = 12;
  const totalPages = Math.max(1, Math.ceil(activeCatTotal / perPage));
  const safePage = Math.max(0, Math.min(catPage, totalPages - 1));
  const [cats, uncatCount, totalProds, activeVpnCount] = await Promise.all([
    listCategories(env, { activeOnly: true, limit: perPage, offset: safePage * perPage }),
    countProducts(env, { activeOnly: true, categoryId: 0 }),
    countProducts(env, { activeOnly: true }),
    settings.vpn_enabled !== "0" ? countVpnServers(env, { activeOnly: true }) : Promise.resolve(0),
  ]);

  const rows = [];
  if (activeVpnCount > 0) {
    rows.push([{ text: t(lang, "vpn_shop_shortcut_btn", { count: activeVpnCount }), callback_data: "menu:vpn" }]);
  }
  const useTwoCol = cats.length >= 2;
  if (useTwoCol) {
    for (let i = 0; i < cats.length; i += 2) {
      const pair = cats.slice(i, i + 2).map((c) => {
        const icon = c.icon || "📂";
        const label = truncate(categoryName(c, lang), 18);
        return {
          text: `${icon} ${label} (${c.product_count || 0})`,
          callback_data: `shop:cat:${c.id}:0`,
        };
      });
      rows.push(pair);
    }
  } else {
    for (const c of cats) {
      const icon = c.icon || "📂";
      rows.push([
        {
          text: `${icon} ${truncate(categoryName(c, lang), 30)} (${c.product_count || 0})`,
          callback_data: `shop:cat:${c.id}:0`,
        },
      ]);
    }
  }

  const nav = paginationRow(safePage, totalPages, "shop:cp:");
  if (nav) rows.push(nav);

  if (uncatCount > 0) {
    rows.push([{ text: `${t(lang, "shop_uncat_label")} (${uncatCount})`, callback_data: "shop:cat:0:0" }]);
  }
  if (totalProds > 0) {
    rows.push([{ text: t(lang, "shop_all_products_btn", { total: totalProds }), callback_data: "shop:all:0" }]);
  }
  rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);

  return renderView(env, chatId, sourceMsg, t(lang, "shop_sections_title"), kb(rows));
}

export async function showShopAllProducts(
  env,
  settings,
  chatId,
  lang,
  page = 0,
  sourceMsg = null,
  { flatMode = false } = {}
) {
  const pageSize = getPageSize(settings);
  const [total, activeVpnCount] = await Promise.all([
    countProducts(env, { activeOnly: true }),
    flatMode && settings.vpn_enabled !== "0" ? countVpnServers(env, { activeOnly: true }) : Promise.resolve(0),
  ]);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const products = await listProducts(env, { activeOnly: true, limit: pageSize, offset: safePage * pageSize });

  const backBtn = flatMode
    ? { text: t(lang, "back"), callback_data: "menu:main" }
    : { text: t(lang, "back_to_sections"), callback_data: "menu:shop" };

  const vpnShortcutRow =
    activeVpnCount > 0
      ? [[{ text: t(lang, "vpn_shop_shortcut_btn", { count: activeVpnCount }), callback_data: "menu:vpn" }]]
      : [];

  if (!products.length) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      `${t(lang, "shop_title")}\n\n${t(lang, "no_products")}`,
      kb([...vpnShortcutRow, [backBtn]])
    );
  }

  const rows = [...vpnShortcutRow, ...productListRows(products, settings, lang)];
  const nav = paginationRow(safePage, totalPages, flatMode ? "shop:p:" : "shop:all:");
  if (nav) rows.push(nav);
  rows.push([backBtn]);

  return renderView(env, chatId, sourceMsg, t(lang, "shop_title"), kb(rows));
}

export async function showShopCategory(env, settings, chatId, lang, categoryId, page = 0, sourceMsg = null) {
  let title;
  let total;
  if (categoryId === 0) {
    total = await countProducts(env, { activeOnly: true, categoryId: 0 });
    title = `<b>${esc(t(lang, "shop_uncat_label"))}</b> (${total}):`;
  } else {
    const cat = await getCategory(env, categoryId);
    if (!cat || Number(cat.is_active) !== 1) {
      return showShop(env, settings, chatId, lang, 0, sourceMsg);
    }
    total = await countProducts(env, { activeOnly: true, categoryId: cat.id });
    title = t(lang, "shop_section_header", {
      icon: esc(cat.icon || "📂"),
      name: esc(categoryName(cat, lang)),
      total,
    });
  }

  const pageSize = getPageSize(settings);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const products = await listProducts(env, {
    activeOnly: true,
    categoryId,
    limit: pageSize,
    offset: safePage * pageSize,
  });

  const rows = productListRows(products, settings, lang);
  if (!products.length) {
    rows.push([{ text: t(lang, "back_to_sections"), callback_data: "menu:shop" }]);
    return renderView(env, chatId, sourceMsg, `${title}\n\n${t(lang, "shop_section_empty")}`, kb(rows));
  }

  const nav = paginationRow(safePage, totalPages, `shop:cat:${categoryId}:`);
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back_to_sections"), callback_data: "menu:shop" }]);
  return renderView(env, chatId, sourceMsg, title, kb(rows));
}

export async function showProduct(env, settings, chatId, lang, productId, sourceMsg = null) {
  const p = await getProduct(env, productId);
  if (!p || !p.is_active) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "product_not_found"),
      kb([
        [{ text: t(lang, "shop"), callback_data: "menu:shop" }],
        [{ text: t(lang, "back"), callback_data: "menu:main" }],
      ])
    );
  }

  const name = productName(p, lang);
  const desc = lang === "en" ? p.description_en || p.description_fa || "" : p.description_fa || p.description_en || "";
  const cur = esc(currencyLabel(settings, lang));
  const minQty = Math.max(1, Number(p.min_qty) || 1);
  const durationDays =
    Number(p.duration_enabled) === 1 ? Math.max(1, Math.min(30, Number(p.duration_days) || 30)) : 0;
  const canOrder = p.stock >= minQty;
  const hasActiveCat = Boolean(p.category_id && Number(p.cat_is_active) === 1);
  const catLabel = hasActiveCat
    ? `${p.cat_icon || "📂"} ${lang === "en" ? p.cat_name_en || p.cat_name_fa || "" : p.cat_name_fa || p.cat_name_en || ""}`
    : "";
  const metaLines = [];
  if (hasActiveCat) metaLines.push(t(lang, "product_category_line", { name: esc(catLabel) }));
  metaLines.push(
    t(lang, "product_price", { price: fmtPrice(p.price), currency: cur }),
    canOrder ? t(lang, "product_stock", { stock: p.stock }) : t(lang, "out_of_stock")
  );
  if (minQty > 1) metaLines.push(t(lang, "product_min_qty_line", { min: minQty }));
  if (durationDays > 0) metaLines.push(t(lang, "product_duration_line", { days: durationDays }));
  const metaBlock = metaLines.join("\n");

  const fullText = `🛍️ <b>${esc(name)}</b>${desc ? `\n\n${esc(desc)}` : ""}\n\n${metaBlock}`;

  const rows = [];
  if (canOrder) rows.push([{ text: t(lang, "order_now"), callback_data: `ord:${p.id}:${minQty}` }]);
  rows.push([{ text: t(lang, "back"), callback_data: hasActiveCat ? `shop:cat:${p.category_id}:0` : "menu:shop" }]);
  const extra = kb(rows);

  if (p.image_url) {
    // Keep Telegram photo caption <= 1024 chars even when HTML entities expand, without splitting tags
    const buildCaption = (d) =>
      `🛍️ <b>${esc(name)}</b>${d ? `\n\n${esc(d)}` : ""}\n\n${metaBlock}`;
    let limit = Math.min(desc.length, 900);
    let caption = buildCaption(desc ? truncate(desc, limit) : "");
    while (caption.length > 1020 && limit > 0) {
      limit = Math.max(0, limit - Math.max(20, Math.ceil((caption.length - 1020) / 2)));
      caption = buildCaption(limit > 0 ? truncate(desc, limit) : "");
    }
    return renderPhotoView(env, chatId, sourceMsg, p.image_url, caption, fullText, extra);
  }

  return renderView(env, chatId, sourceMsg, fullText, extra);
}

export async function showOrderConfirm(env, settings, chatId, lang, userRow, productId, requestedQty = 1, sourceMsg = null) {
  const p = await getProduct(env, productId);
  if (!p || !p.is_active || p.stock <= 0) {
    return renderView(env, chatId, sourceMsg, t(lang, "product_not_found"), backKeyboard(lang, "menu:shop"));
  }

  const minQty = Math.max(1, Number(p.min_qty) || 1);
  const maxQty = Math.min(p.stock, MAX_ORDER_QTY);
  if (maxQty < minQty) {
    return renderView(env, chatId, sourceMsg, t(lang, "out_of_stock"), backKeyboard(lang, "menu:shop"));
  }
  const qty = Math.max(minQty, Math.min(requestedQty, maxQty));
  const durationDays =
    Number(p.duration_enabled) === 1 ? Math.max(1, Math.min(30, Number(p.duration_days) || 30)) : 0;
  const total = Number(p.price) * qty;
  const cur = esc(currencyLabel(settings, lang));
  const balance = userRow?.wallet_balance || 0;
  const walletOn = settings.wallet_enabled === "1";
  const manualOn = settings.manual_order_enabled === "1";

  const lines = [
    t(lang, "confirm_order_title"),
    "",
    `🛍️ <b>${esc(productName(p, lang))}</b>`,
    t(lang, "order_unit_price", { price: fmtPrice(p.price), currency: cur }),
    t(lang, "order_qty_line", { qty }),
  ];
  if (minQty > 1) lines.push(t(lang, "product_min_qty_line", { min: minQty }));
  if (durationDays > 0) lines.push(t(lang, "product_duration_line", { days: durationDays }));
  lines.push(t(lang, "order_total_line", { total: fmtPrice(total), currency: cur }));
  if (walletOn) {
    lines.push(t(lang, "wallet_balance_line", { balance: fmtPrice(balance), currency: cur }));
  }

  const rows = [];
  if (maxQty > minQty) {
    rows.push([
      { text: qty > minQty ? "➖" : "·", callback_data: qty > minQty ? `ord:${p.id}:${qty - 1}` : "noop" },
      { text: `${qty} / ${maxQty}`, callback_data: "noop" },
      { text: qty < maxQty ? "➕" : "·", callback_data: qty < maxQty ? `ord:${p.id}:${qty + 1}` : "noop" },
    ]);
    if (maxQty - minQty >= 10) {
      const stepRow = [];
      if (qty - 10 >= minQty) stepRow.push({ text: "-10", callback_data: `ord:${p.id}:${qty - 10}` });
      if (qty - 5 >= minQty) stepRow.push({ text: "-5", callback_data: `ord:${p.id}:${qty - 5}` });
      if (qty + 5 <= maxQty) stepRow.push({ text: "+5", callback_data: `ord:${p.id}:${qty + 5}` });
      if (qty + 10 <= maxQty) stepRow.push({ text: "+10", callback_data: `ord:${p.id}:${qty + 10}` });
      if (stepRow.length) rows.push(stepRow);
    }
  }

  const nonce = randomNonce(4);
  if (walletOn) {
    rows.push([{ text: t(lang, "pay_with_wallet"), callback_data: `cfm:${p.id}:${qty}:w:${nonce}` }]);
  }
  if (manualOn) {
    rows.push([{ text: t(lang, "pay_manual"), callback_data: `cfm:${p.id}:${qty}:m:${nonce}` }]);
  }
  if (!walletOn && !manualOn) {
    lines.push("", t(lang, "no_payment_methods"));
  }
  rows.push([{ text: t(lang, "cancel"), callback_data: `prod:${p.id}` }]);

  return renderView(env, chatId, sourceMsg, lines.join("\n"), kb(rows));
}

export async function handleConfirmOrder(
  env,
  settings,
  chatId,
  lang,
  from,
  productId,
  qty,
  methodCode,
  nonce,
  sourceMsg,
  answerCb
) {
  const paymentMethod = methodCode === "w" ? "wallet" : "manual";
  if (paymentMethod === "wallet" && settings.wallet_enabled !== "1") {
    await answerCb(t(lang, "wallet_disabled"), true);
    return;
  }
  if (paymentMethod === "manual" && settings.manual_order_enabled !== "1") {
    await answerCb(t(lang, "no_payment_methods"), true);
    return;
  }
  if (paymentMethod === "manual") {
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_ORDER_QTY) {
      await answerCb(t(lang, "order_failed"), true);
      return;
    }
    const product = await getProduct(env, productId);
    const minQty = Math.max(1, Number(product?.min_qty) || 1);
    if (!product || !product.is_active) {
      await answerCb(t(lang, "product_not_found"), true);
      return renderView(env, chatId, sourceMsg, t(lang, "product_not_found"), backKeyboard(lang, "menu:shop"));
    }
    if (qty < minQty) {
      await answerCb(t(lang, "below_min_qty_toast", { min: minQty }), true);
      const uRow = await getUser(env, from.id);
      return showOrderConfirm(env, settings, chatId, lang, uRow, productId, minQty, sourceMsg);
    }
    if (Number(product.stock) < qty) {
      await answerCb(t(lang, "out_of_stock_toast"), true);
      return renderView(env, chatId, sourceMsg, t(lang, "out_of_stock"), backKeyboard(lang, "menu:shop"));
    }
    const totalPrice = Number(product.price) * qty;
    if (!Number.isSafeInteger(totalPrice) || totalPrice < 0) {
      await answerCb(t(lang, "order_failed"), true);
      return;
    }
    await answerCb();
    return beginManualOrderCheckout(env, settings, chatId, lang, from.id, sourceMsg, {
      kind: "shop", productId, quantity: qty, nonce,
    }, productName(product, lang), totalPrice);
  }

  let result;
  try {
    result = await placeOrder(env, {
      userId: from.id,
      productId,
      quantity: qty,
      paymentMethod,
      nonce,
    });
  } catch (e) {
    console.error("placeOrder failed", e);
    await answerCb();
    return renderView(env, chatId, sourceMsg, t(lang, "order_failed"), backKeyboard(lang));
  }

  const cur = esc(currencyLabel(settings, lang));
  if (!result.ok) {
    if (result.reason === "duplicate") {
      await answerCb(t(lang, "duplicate_order_toast"), false);
      return;
    }
    if (result.reason === "below_min_qty") {
      await answerCb(t(lang, "below_min_qty_toast", { min: result.minQty }), true);
      const uRow = await getUser(env, from.id);
      return showOrderConfirm(env, settings, chatId, lang, uRow, productId, result.minQty, sourceMsg);
    }
    if (result.reason === "out_of_stock") {
      await answerCb(t(lang, "out_of_stock_toast"), true);
      return renderView(env, chatId, sourceMsg, t(lang, "out_of_stock"), backKeyboard(lang, "menu:shop"));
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
        rows.push([{ text: t(lang, "pay_manual"), callback_data: `cfm:${productId}:${qty}:m:${randomNonce(4)}` }]);
      }
      rows.push([{ text: t(lang, "back"), callback_data: `ord:${productId}:${qty}` }]);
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
    return renderView(env, chatId, sourceMsg, t(lang, "product_not_found"), backKeyboard(lang, "menu:shop"));
  }

  await answerCb();

  const pName = esc(productName(result.product, lang));
  const paymentInfo = paymentMethod === "wallet" ? null : cardTransferDetails(settings, lang, result.totalPrice);
  const userMsg =
    paymentMethod === "wallet"
      ? t(lang, "order_created_wallet", {
          id: result.orderId,
          product: pName,
          qty: result.quantity,
          price: fmtPrice(result.totalPrice),
          balance: fmtPrice(result.balanceAfter),
          currency: cur,
        })
      : t(lang, "order_created_manual", {
          id: result.orderId,
          product: pName,
          qty: result.quantity,
          payment_details: paymentInfo.details,
        });
  const userRows = [
    ...(paymentInfo?.copyButtons || []),
    ...(paymentMethod === "wallet" ? [] : [[{ text: t(lang, "order_receipt_btn"), callback_data: `ord:receipt:${result.orderId}` }]]),
    [{ text: t(lang, "my_orders"), callback_data: "menu:orders" }],
    [{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }],
  ];

  await renderView(env, chatId, sourceMsg, userMsg, kb(userRows));

  // If paid instantly via wallet, award referral commission immediately
  if (result.status === "paid") {
    const comm = await awardReferralCommission(env, settings, result.orderId);
    if (comm) await sendReferralCommissionNotification(env, settings, comm);
  }

  // Notify each admin in THEIR OWN language
  const adminIds = getAdminIds(env);
  for (const aid of adminIds) {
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
    await notifyUser(
      env,
      aid,
      t(aLang, "new_order_admin", {
        id: result.orderId,
        customer: userLink(from.id, from.first_name, from.username),
        user_id: from.id,
        product: esc(productName(result.product, aLang)),
        qty: result.quantity,
        duration_line:
          (result.durationDays || 0) > 0 ? `\n${t(aLang, "product_duration_line", { days: result.durationDays })}` : "",
        price: fmtPrice(result.totalPrice),
        currency: aCur,
        method: payMethodLabel(aLang, result.paymentMethod),
        status: statusLabel(aLang, result.status),
      }),
      kb(aRows)
    );
  }
}

export async function startOrderReceipt(env, settings, chatId, lang, userId, orderId, sourceMsg = null) {
  const order = await getOrder(env, orderId);
  if (!order || Number(order.user_id) !== Number(userId) || order.payment_method !== "manual" || order.status !== "pending" || Number(order.is_archived) === 1) {
    return renderView(env, chatId, sourceMsg, t(lang, "order_receipt_unavailable"), backKeyboard(lang, "menu:orders"));
  }
  await setState(env, userId, "order_receipt", 0, { orderId: order.id });
  return renderView(
    env,
    chatId,
    sourceMsg,
    t(lang, "order_receipt_prompt", { id: order.id }),
    kb([[{ text: t(lang, "cancel"), callback_data: "menu:orders" }]])
  );
}

export async function showMyOrders(env, settings, chatId, lang, userId, page = 0, sourceMsg = null) {
  const pageSize = getPageSize(settings);
  const total = await countUserOrders(env, userId);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const orders = await listUserOrders(env, userId, { limit: pageSize, offset: safePage * pageSize });
  const cur = esc(currencyLabel(settings, lang));

  let text;
  if (!orders.length) {
    text = t(lang, "no_orders");
  } else {
    const lines = orders.map((o) => {
      const name = esc(productName(o, lang));
      const qtyTxt = (o.quantity || 1) > 1 ? ` ×${o.quantity}` : "";
      const unlimitedBadge = (o.vpn_months || 0) > 0
        ? `${t(lang, "vpn_month_badge", { months: o.vpn_months })}${t(lang, "vpn_users_badge", { users: o.vpn_users })}`
        : "";
      const gbBadge = (o.vpn_gb || 0) > 0 ? t(lang, "vpn_order_gb_badge", { gb: o.vpn_gb }) : "";
      const durBadge = (o.duration_days || 0) > 0 ? t(lang, "order_duration_badge", { days: o.duration_days }) : "";
      const delivBadge = (o.delivery_count || 0) > 0 ? t(lang, "order_delivered_badge") : "";
      const receiptStatus = o.status === "pending" && o.payment_method === "manual"
        ? `\n${t(lang, o.receipt_file_id || o.receipt_text ? "order_receipt_sent_status" : "order_receipt_missing_status")}`
        : "";
      return (
        `<b>#${o.id}</b> • ${name}${qtyTxt}${gbBadge}${durBadge}${unlimitedBadge}\n` +
        `💰 ${fmtPrice(o.total_price)} ${cur} (${payMethodLabel(lang, o.payment_method)})\n` +
        `${statusLabel(lang, o.status)}${delivBadge} • <i>${formatShortDate(o.created_at)}</i>${receiptStatus}`
      );
    });
    text = `${t(lang, "my_orders_title")}\n\n${lines.join("\n\n")}`;
  }

  const rows = [];
  for (const order of orders) {
    if (order.status === "pending" && order.payment_method === "manual" && !order.receipt_file_id && !order.receipt_text) {
      rows.push([{ text: `${t(lang, "order_receipt_btn")} #${order.id}`, callback_data: `ord:receipt:${order.id}` }]);
    }
  }
  const nav = paginationRow(safePage, totalPages, "ords:p:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "vpn_menu_btn"), callback_data: "menu:vpn" }]);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

// ---------------- Profile & Referrals ----------------

export async function showProfile(env, settings, chatId, lang, userRow, sourceMsg = null) {
  const stats = await getUserProfileStats(env, userRow.id);
  const cur = esc(currencyLabel(settings, lang));
  const fullName = [userRow.first_name, userRow.last_name].filter(Boolean).join(" ") || "—";
  const uname = normalizeUsername(userRow.username);
  const referrerStr = stats.referrer
    ? userLink(stats.referrer.id, stats.referrer.first_name, stats.referrer.username)
    : t(lang, "no_referrer");

  const text = t(lang, "profile_body", {
    name: esc(fullName),
    id: userRow.id,
    username: uname ? `@${esc(uname)}` : t(lang, "no_username"),
    joined: formatShortDate(userRow.created_at),
    referrer: referrerStr,
    balance: fmtPrice(userRow.wallet_balance || 0),
    currency: cur,
    orders_count: stats.ordersCount,
    spent: fmtPrice(stats.totalSpent),
    ref_count: stats.refCount,
    ref_earned: fmtPrice(stats.refEarned),
  });

  const rows = [];
  const topRow = [];
  if (settings.referral_enabled === "1") {
    topRow.push({ text: t(lang, "referral_btn"), callback_data: "menu:ref" });
  }
  if (settings.wallet_enabled === "1") {
    topRow.push({ text: t(lang, "wallet"), callback_data: "menu:wallet" });
  }
  if (topRow.length) rows.push(topRow);
  rows.push([{ text: t(lang, "my_orders"), callback_data: "menu:orders" }]);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:main" }]);

  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

export async function showReferralPage(env, settings, chatId, lang, userRow, sourceMsg = null) {
  if (settings.referral_enabled !== "1") {
    return renderView(env, chatId, sourceMsg, t(lang, "referral_disabled"), backKeyboard(lang, "menu:profile"));
  }

  const [stats, botUsername] = await Promise.all([
    getUserProfileStats(env, userRow.id),
    getBotUsername(env, settings),
  ]);

  if (!botUsername) {
    return renderView(env, chatId, sourceMsg, t(lang, "referral_bot_username_missing"), backKeyboard(lang, "menu:profile"));
  }

  const rawShop = shopName(settings, lang);
  const rawCur = currencyLabel(settings, lang);
  const bonus = parseStrictInt(settings.referral_bonus, { min: 0 }) ?? 0;
  const percent = parseStrictInt(settings.referral_commission_percent, { min: 0, max: 100 }) ?? 0;
  const inviteLink = `https://t.me/${botUsername}?start=ref_${userRow.id}`;

  const customIntro = lang === "en" ? settings.referral_text_en : settings.referral_text_fa;
  const introBlock =
    customIntro && customIntro.trim()
      ? renderSafeTemplate(customIntro, {
          shop: rawShop,
          bonus: fmtPrice(bonus),
          percent,
          currency: rawCur,
        }) + "\n\n"
      : t(lang, "referral_default_intro", { shop: esc(rawShop) });

  const text = t(lang, "referral_page", {
    custom_text: introBlock,
    bonus: fmtPrice(bonus),
    percent,
    currency: esc(rawCur),
    count: stats.refCount,
    earned: fmtPrice(stats.refEarned),
    link: esc(inviteLink),
  });

  const shareText = t(lang, "referral_share_text", { shop: rawShop });
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(inviteLink)}&text=${encodeURIComponent(shareText)}`;

  const rows = [
    [{ text: t(lang, "referral_share_btn"), url: shareUrl }],
    [{ text: t(lang, "referral_list_btn", { count: stats.refCount }), callback_data: "ref:list:0" }],
    [
      { text: t(lang, "profile"), callback_data: "menu:profile" },
      { text: t(lang, "main_menu_btn"), callback_data: "menu:main" },
    ],
  ];

  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

export async function showReferralList(env, settings, chatId, lang, userId, page = 0, sourceMsg = null) {
  const pageSize = getPageSize(settings);
  const total = await countReferrals(env, userId);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const items = await listReferrals(env, userId, { limit: pageSize, offset: safePage * pageSize });
  const cur = esc(currencyLabel(settings, lang));

  let text;
  if (!items.length) {
    text = t(lang, "referral_list_empty");
  } else {
    const lines = items.map((r, i) => {
      const idx = safePage * pageSize + i + 1;
      const earned = (r.signup_bonus || 0) + (r.total_commission || 0);
      const earnedTxt = earned > 0 ? ` • 🎁 +${fmtPrice(earned)} ${cur}` : "";
      return `${idx}. ${userLink(r.referred_id, r.first_name, r.username)}\n📅 <i>${formatShortDate(r.created_at)}</i>${earnedTxt}`;
    });
    text = `${t(lang, "referral_list_title", { count: total })}\n\n${lines.join("\n\n")}`;
  }

  const rows = [];
  const nav = paginationRow(safePage, totalPages, "ref:list:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:ref" }]);
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

// ---------------- Wallet & Top-up ----------------

export async function showWallet(env, settings, chatId, lang, userRow, sourceMsg = null) {
  if (settings.wallet_enabled !== "1") {
    return renderView(env, chatId, sourceMsg, t(lang, "wallet_disabled"), backKeyboard(lang));
  }
  const stats = await getUserProfileStats(env, userRow.id);
  const cur = esc(currencyLabel(settings, lang));
  const text = t(lang, "wallet_page", {
    balance: fmtPrice(userRow.wallet_balance || 0),
    currency: cur,
    pending: stats.pendingTopups,
  });

  const rows = [
    [{ text: t(lang, "wallet_topup_btn"), callback_data: "wal:topup" }],
    [
      { text: t(lang, "wallet_tx_btn"), callback_data: "wal:tx:0" },
      { text: t(lang, "wallet_reqs_btn"), callback_data: "wal:reqs:0" },
    ],
    [
      { text: t(lang, "profile"), callback_data: "menu:profile" },
      { text: t(lang, "main_menu_btn"), callback_data: "menu:main" },
    ],
  ];
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

export async function showTopupAmounts(env, settings, chatId, lang, sourceMsg = null) {
  if (settings.wallet_enabled !== "1") {
    return renderView(env, chatId, sourceMsg, t(lang, "wallet_disabled"), backKeyboard(lang));
  }
  const minTopup = parseStrictInt(settings.min_topup, { min: 1 }) ?? 10000;
  const presets = parsePresets(settings.topup_presets).filter((n) => n >= minTopup);
  const cur = currencyLabel(settings, lang);

  const rows = [];
  for (let i = 0; i < presets.length; i += 2) {
    const pair = presets.slice(i, i + 2).map((amt) => ({
      text: `${fmtPrice(amt)} ${cur}`,
      callback_data: `wal:amt:${amt}`,
    }));
    rows.push(pair);
  }
  rows.push([{ text: t(lang, "wallet_custom_amount_btn"), callback_data: "wal:custom" }]);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:wallet" }]);

  return renderView(
    env,
    chatId,
    sourceMsg,
    t(lang, "wallet_choose_amount", { min: fmtPrice(minTopup), currency: esc(cur) }),
    kb(rows)
  );
}

export async function startCustomTopupAmount(env, settings, chatId, lang, userId, sourceMsg = null) {
  const minTopup = parseStrictInt(settings.min_topup, { min: 1 }) ?? 10000;
  const cur = esc(currencyLabel(settings, lang));
  await setState(env, userId, "topup_amount", 0, {});
  return renderView(
    env,
    chatId,
    sourceMsg,
    t(lang, "wallet_enter_amount", { min: fmtPrice(minTopup), currency: cur }),
    kb([[{ text: t(lang, "cancel"), callback_data: "wal:cancel" }]])
  );
}

export async function startTopupReceiptStep(env, settings, chatId, lang, userId, amount, sourceMsg = null) {
  const cur = esc(currencyLabel(settings, lang));
  await setState(env, userId, "topup_receipt", 0, { amount });

  let cardBlock;
  if (settings.payment_card && settings.payment_card.trim()) {
    cardBlock = t(lang, "wallet_card_line", { card: esc(settings.payment_card.trim()) });
    if (settings.payment_card_holder && settings.payment_card_holder.trim()) {
      cardBlock += t(lang, "wallet_holder_line", { holder: esc(settings.payment_card_holder.trim()) });
    }
    cardBlock += "\n\n";
  } else {
    cardBlock = t(lang, "wallet_no_card_notice", { support: esc(supportHandle(settings)) }) + "\n\n";
  }

  const customInfo = lang === "en" ? settings.topup_info_en : settings.topup_info_fa;
  const instructions = customInfo && customInfo.trim() ? esc(customInfo) : t(lang, "wallet_default_instructions");

  const text = t(lang, "wallet_payment_details", {
    amount: fmtPrice(amount),
    currency: cur,
    card_block: cardBlock,
    instructions,
  });

  const copyButtons = cardTransferDetails(settings, lang, amount).copyButtons;
  return renderView(env, chatId, sourceMsg, text, kb([
    ...copyButtons,
    [{ text: t(lang, "cancel"), callback_data: "wal:cancel" }],
  ]));
}

export async function showWalletTransactions(env, settings, chatId, lang, userId, page = 0, sourceMsg = null) {
  const pageSize = getPageSize(settings);
  const total = await countWalletTransactions(env, userId);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const txs = await listWalletTransactions(env, userId, { limit: pageSize, offset: safePage * pageSize });
  const cur = esc(currencyLabel(settings, lang));

  let text;
  if (!txs.length) {
    text = t(lang, "wallet_tx_empty");
  } else {
    const lines = txs.map((tx) => {
      const sign = tx.amount >= 0 ? "+" : "-";
      const noteTxt = tx.note ? ` • ${esc(truncate(tx.note, 60))}` : "";
      return (
        `${txTypeLabel(lang, tx.type)}: <b>${sign}${fmtPrice(Math.abs(tx.amount))} ${cur}</b>\n` +
        `💳 ${fmtPrice(tx.balance_after)} ${cur}${noteTxt} • <i>${formatShortDate(tx.created_at)}</i>`
      );
    });
    text = `${t(lang, "wallet_tx_title")}\n\n${lines.join("\n\n")}`;
  }

  const rows = [];
  const nav = paginationRow(safePage, totalPages, "wal:tx:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:wallet" }]);
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

export async function showUserTopups(env, settings, chatId, lang, userId, page = 0, sourceMsg = null) {
  const pageSize = getPageSize(settings);
  const total = await countUserTopups(env, userId);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const reqs = await listUserTopups(env, userId, { limit: pageSize, offset: safePage * pageSize });
  const cur = esc(currencyLabel(settings, lang));

  let text;
  if (!reqs.length) {
    text = t(lang, "wallet_reqs_empty");
  } else {
    const lines = reqs.map((r) => {
      const st = t(lang, `topup_status_${r.status || "pending"}`);
      return `<b>#${r.id}</b> • 💰 ${fmtPrice(r.amount)} ${cur}\n${st} • <i>${formatShortDate(r.created_at)}</i>`;
    });
    text = `${t(lang, "wallet_reqs_title")}\n\n${lines.join("\n\n")}`;
  }

  const rows = [];
  const nav = paginationRow(safePage, totalPages, "wal:reqs:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:wallet" }]);
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

/**
 * Handles active multi-step user states (e.g. wallet top-up amount & receipt photo/text).
 * Returns true if the message was consumed.
 */
async function handleOrderReceiptMessage(env, settings, msg, userRow, stateRow, lang) {
  const chatId = msg.chat.id;
  const photoFileId = extractPhotoFileId(msg);
  const receiptText = String(photoFileId ? msg.caption || "" : msg.text || "").trim();
  if (!photoFileId && !receiptText) {
    await sendMessage(env, chatId, t(lang, "order_receipt_required"), kb([[{ text: t(lang, "cancel"), callback_data: "menu:orders" }]]));
    return true;
  }

  let orderId = parseStrictInt(stateRow.data?.orderId, { min: 1 });
  let order = orderId ? await getOrder(env, orderId) : null;
  const draft = stateRow.data?.draft;
  if (draft && typeof draft === "object") {
    let result;
    try {
      if (draft.kind === "shop") {
        result = await placeOrder(env, {
          userId: userRow.id,
          productId: parseStrictInt(draft.productId, { min: 1 }),
          quantity: parseStrictInt(draft.quantity, { min: 1, max: MAX_ORDER_QTY }),
          paymentMethod: "manual",
          nonce: String(draft.nonce || ""),
          expectedTotalPrice: parseStrictInt(draft.expectedTotalPrice, { min: 0 }),
          receiptFileId: photoFileId || "",
          receiptText,
        });
      } else if (draft.kind === "vpn") {
        result = await placeVpnOrder(env, {
          userId: userRow.id,
          serverId: parseStrictInt(draft.serverId, { min: 1 }),
          gb: parseStrictInt(draft.gb, { min: 0 }),
          days: parseStrictInt(draft.days, { min: 0 }),
          months: parseStrictInt(draft.months, { min: 0 }),
          users: parseStrictInt(draft.users, { min: 0 }),
          paymentMethod: "manual",
          nonce: String(draft.nonce || ""),
          expectedTotalPrice: parseStrictInt(draft.expectedTotalPrice, { min: 0 }),
          receiptFileId: photoFileId || "",
          receiptText,
        });
      } else {
        result = { ok: false, reason: "invalid_draft" };
      }
    } catch (error) {
      console.error("manual order creation failed", error);
      result = { ok: false, reason: "failed" };
    }
    if (!result?.ok && result?.reason === "duplicate" && result.orderId) {
      const existing = await getOrder(env, result.orderId);
      if (existing && Number(existing.user_id) === Number(userRow.id) && (existing.receipt_file_id || existing.receipt_text)) {
        order = existing;
      }
    }
    if (!order && result?.ok) {
      orderId = result.orderId;
      order = await getOrder(env, orderId);
    }
    if (!order || Number(order.user_id) !== Number(userRow.id) || order.status !== "pending" || order.payment_method !== "manual" || Number(order.is_archived) === 1 || (!order.receipt_file_id && !order.receipt_text)) {
      await clearState(env, userRow.id);
      const msgKey = result?.reason === "price_changed" ? "order_checkout_price_changed"
        : result?.reason === "out_of_stock" ? "out_of_stock"
        : result?.reason === "duplicate" ? "duplicate_order_toast" : "order_receipt_checkout_failed";
      await sendMessage(env, chatId, t(lang, msgKey), mainMenuKeyboard(env, settings, lang, userRow.id));
      return true;
    }
    orderId = order.id;
  } else {
    if (!order || Number(order.user_id) !== Number(userRow.id) || order.status !== "pending" || order.payment_method !== "manual" || Number(order.is_archived) === 1) {
      await clearState(env, userRow.id);
      await sendMessage(env, chatId, t(lang, "order_receipt_unavailable"), mainMenuKeyboard(env, settings, lang, userRow.id));
      return true;
    }

    const saved = await attachOrderReceipt(env, {
      orderId,
      userId: userRow.id,
      fileId: photoFileId || "",
      receiptText,
    });
    if (!saved) {
      await clearState(env, userRow.id);
      await sendMessage(env, chatId, t(lang, "order_receipt_unavailable"), mainMenuKeyboard(env, settings, lang, userRow.id));
      return true;
    }
    order = await getOrder(env, orderId);
  }

  await clearState(env, userRow.id);
  await sendMessage(
    env,
    chatId,
    t(lang, "order_receipt_submitted", { id: orderId }),
    kb([[{ text: t(lang, "my_orders"), callback_data: "menu:orders" }], [{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }]])
  );

  const admins = getAdminIds(env);
  for (const adminId of admins) {
    const adminLang = await getUserLangById(env, adminId, "fa");
    const currency = esc(currencyLabel(settings, adminLang));
    const receiptLine = receiptText
      ? t(adminLang, "order_receipt_text_admin", { text: esc(truncate(receiptText, 200)) })
      : "";
    const durationLine = (order.vpn_months || 0) > 0
      ? `\n${t(adminLang, "vpn_month_users_line", { months: t(adminLang, "vpn_month_unit", { months: order.vpn_months }), users: order.vpn_users })}`
      : ((order.vpn_gb || 0) > 0 ? `\n${t(adminLang, "vpn_order_gb_line", { gb: order.vpn_gb })}` : "") +
        ((order.duration_days || 0) > 0 ? `\n${t(adminLang, "product_duration_line", { days: order.duration_days })}` : "");
    const caption = t(adminLang, "order_receipt_admin", {
      id: orderId,
      customer: userLink(userRow.id, userRow.first_name, userRow.username),
      user_id: userRow.id,
      product: esc(productName(order, adminLang)),
      duration_line: durationLine,
      price: fmtPrice(order.total_price),
      currency,
      receipt_text: receiptLine,
    });
    const actionKeyboard = kb([
      [{ text: t(adminLang, "btn_approve_and_deliver"), callback_data: `adm:opayd:${orderId}` }],
      [
        { text: t(adminLang, "btn_approve_order"), callback_data: `adm:opay:${orderId}` },
        { text: t(adminLang, "btn_cancel_order"), callback_data: `adm:ocan:${orderId}` },
      ],
      [{ text: t(adminLang, "view_order_btn", { id: orderId }), callback_data: `adm:o:${orderId}` }],
    ]);
    if (photoFileId) {
      const sent = await notifyUserPhoto(env, adminId, photoFileId, caption, actionKeyboard);
      if (!sent.ok && !sent.blocked) await notifyUser(env, adminId, caption, actionKeyboard);
    } else {
      await notifyUser(env, adminId, caption, actionKeyboard);
    }
  }
  return true;
}

export async function handleUserStateMessage(env, settings, msg, userRow, lang) {
  const stateRow = await getState(env, userRow.id);
  if (!stateRow) return false;
  if (!["topup_amount", "topup_receipt", "order_receipt"].includes(stateRow.state)) return false;

  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  if (parseCommand(text)?.cmd === "/cancel") {
    await clearState(env, userRow.id);
    await sendMessage(env, chatId, t(lang, "cancelled"), mainMenuKeyboard(env, settings, lang, userRow.id));
    return true;
  }

  if (stateRow.state === "order_receipt") {
    return handleOrderReceiptMessage(env, settings, msg, userRow, stateRow, lang);
  }

  if (settings.wallet_enabled !== "1") {
    await clearState(env, userRow.id);
    await sendMessage(env, chatId, t(lang, "wallet_disabled"), mainMenuKeyboard(env, settings, lang, userRow.id));
    return true;
  }

  if (stateRow.state === "topup_amount") {
    const minTopup = parseStrictInt(settings.min_topup, { min: 1 }) ?? 10000;
    const amount = parseStrictInt(text, { min: minTopup, max: 1_000_000_000 });
    if (amount === null) {
      await sendMessage(
        env,
        chatId,
        t(lang, "wallet_invalid_amount", { min: fmtPrice(minTopup), currency: esc(currencyLabel(settings, lang)) }),
        kb([[{ text: t(lang, "cancel"), callback_data: "wal:cancel" }]])
      );
      return true;
    }
    await startTopupReceiptStep(env, settings, chatId, lang, userRow.id, amount, null);
    return true;
  }

  if (stateRow.state === "topup_receipt") {
    const photoFileId = extractPhotoFileId(msg);
    const receiptText = (photoFileId ? msg.caption || "" : text).trim();
    if (!photoFileId && !receiptText) {
      await sendMessage(
        env,
        chatId,
        t(lang, "wallet_receipt_required"),
        kb([[{ text: t(lang, "cancel"), callback_data: "wal:cancel" }]])
      );
      return true;
    }

    const amount = stateRow.data?.amount || 0;
    const topupId = await createTopupRequest(env, {
      userId: userRow.id,
      amount,
      receiptFileId: photoFileId || "",
      receiptText,
    });
    await clearState(env, userRow.id);

    const cur = esc(currencyLabel(settings, lang));
    await sendMessage(
      env,
      chatId,
      t(lang, "wallet_topup_submitted", { id: topupId, amount: fmtPrice(amount), currency: cur }),
      kb([
        [{ text: t(lang, "wallet"), callback_data: "menu:wallet" }],
        [{ text: t(lang, "main_menu_btn"), callback_data: "menu:main" }],
      ])
    );

    // Notify all admins in each admin's language (include receipt photo if sent!)
    const adminIds = getAdminIds(env);
    for (const aid of adminIds) {
      const aLang = await getUserLangById(env, aid, "fa");
      const aCur = esc(currencyLabel(settings, aLang));
      const caption = t(aLang, "new_topup_admin", {
        id: topupId,
        customer: userLink(userRow.id, userRow.first_name, userRow.username),
        user_id: userRow.id,
        amount: fmtPrice(amount),
        currency: aCur,
        receipt: receiptText ? esc(truncate(receiptText, 400)) : "📸",
      });
      const actionKb = kb([
        [{ text: t(aLang, "btn_approve_topup_deliver"), callback_data: `adm:tappd:${topupId}` }],
        [
          { text: t(aLang, "btn_approve_topup"), callback_data: `adm:tapp:${topupId}` },
          { text: t(aLang, "btn_reject_topup"), callback_data: `adm:trej:${topupId}` },
        ],
      ]);
      if (photoFileId) {
        const res = await notifyUserPhoto(env, aid, photoFileId, caption, actionKb);
        if (!res.ok && !res.blocked) {
          await notifyUser(env, aid, caption, actionKb);
        }
      } else {
        await notifyUser(env, aid, caption, actionKb);
      }
    }
    return true;
  }

  return false;
}
