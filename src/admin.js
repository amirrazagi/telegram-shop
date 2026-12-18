// Complete Admin Panel: stats, products CRUD, orders management, top-up approvals,
// user & wallet management, full dynamic settings editor, and safe batched broadcast.

import { t } from "./i18n.js";
import {
  MAX_CATEGORIES,
  MAX_ORDER_QTY,
  adjustWallet,
  approveOrder,
  archiveRecords,
  awardReferralCommission,
  cancelOrder,
  clearState,
  countArchiveBatches,
  countArchivedOrders,
  countArchivedTopups,
  countBroadcastTargets,
  countCategories,
  countOrders,
  countProducts,
  countTopupRequests,
  countUsers,
  countWalletTransactions,
  clearTopupReceipt,
  deleteUserAndData,
  deleteOrderPermanently,
  deleteTopupPermanently,
  deleteArchivedBatchPermanently,
  deleteAllArchivedRecords,
  deleteAllOrdersPermanently,
  createCategory,
  createProduct,
  deleteCategorySafe,
  deleteProductSafe,
  createTestimonial,
  countTestimonials,
  deleteTestimonial,
  getTestimonial,
  listTestimonials,
  fetchBroadcastBatch,
  getAdminCounters,
  getArchiveBatch,
  getArchiveSummary,
  getCategory,
  getFullStats,
  getOrder,
  getProduct,
  getState,
  getTopupRequest,
  getUser,
  getUserProfileStats,
  listArchiveBatches,
  listArchivedOrders,
  listArchivedTopups,
  listCategories,
  listOrders,
  listProducts,
  listTopupRequests,
  listUsers,
  listWalletTransactions,
  loadVpnPricing,
  saveVpnPrice,
  recordOrderDelivery,
  restoreArchiveBatch,
  reviewTopupRequest,
  searchUsers,
  setCategoryCount,
  setProductDurationDays,
  setSetting,
  setState,
  toggleCategoryActive,
  toggleProductActive,
  toggleProductDuration,
  toggleUserBan,
  updateCategoryField,
  updateProductField,
} from "./db.js";
import { adminMenuKeyboard, kb, paginationRow } from "./keyboards.js";
import {
  SETTING_BY_CODE,
  SETTING_GROUPS,
  SETTINGS_DEF,
  currencyLabel,
  getPageSize,
  settingHint,
  settingLabel,
  supportHandle,
  validateSettingInput,
} from "./settings-schema.js";
import { copyMessageToUser, notifyUser, notifyUserPhoto, renderPhotoView, renderView, sendMessage, sendPhoto } from "./telegram.js";
import {
  esc,
  extractPhotoFileId,
  fmtPrice,
  formatShortDate,
  isAdmin,
  isValidImageRef,
  parseCommand,
  parsePage,
  parsePositiveId,
  parseStrictInt,
  truncate,
  userLink,
} from "./utils.js";
import {
  categoryName,
  payMethodLabel,
  productName,
  sendReferralCommissionNotification,
  statusLabel,
  txTypeLabel,
} from "./views.js";
import { handleVpnAdminCallback, handleVpnAdminStateMessage } from "./vpn.js";

// Keeps each Worker invocation well under Cloudflare Workers Free Tier's 50-subrequest limit.
export const BROADCAST_BATCH_SIZE = 30;

const PRODUCT_FIELD_MAP = {
  nf: { col: "name_fa", kind: "required", labelKey: "edit_name_fa" },
  ne: { col: "name_en", kind: "required", labelKey: "edit_name_en" },
  df: { col: "description_fa", kind: "text", labelKey: "edit_desc_fa" },
  de: { col: "description_en", kind: "text", labelKey: "edit_desc_en" },
  pr: { col: "price", kind: "num", labelKey: "edit_price" },
  st: { col: "stock", kind: "num", labelKey: "edit_stock" },
  mq: { col: "min_qty", kind: "min_qty", labelKey: "edit_min_qty" },
  dd: { col: "duration_days", kind: "duration", labelKey: "edit_duration_days" },
  im: { col: "image_url", kind: "image", labelKey: "edit_image" },
};

const DURATION_PRESET_ROWS = [
  [1, 3, 7, 10],
  [14, 15, 20, 30],
];

const CATEGORY_FIELD_MAP = {
  nf: { col: "name_fa", kind: "required", labelKey: "edit_name_fa" },
  ne: { col: "name_en", kind: "required", labelKey: "edit_name_en" },
  ic: { col: "icon", kind: "icon", labelKey: "cat_edit_icon" },
  so: { col: "sort_order", kind: "sort", labelKey: "cat_edit_sort" },
};

const CAT_COUNT_PRESET_ROWS = [
  [0, 2, 3, 4],
  [5, 6, 8, 10],
];

const ORDER_FILTERS = {
  a: { status: null, labelKey: "filter_all" },
  p: { status: "pending", labelKey: "filter_pending" },
  d: { status: "paid", labelKey: "filter_paid" },
  c: { status: "cancelled", labelKey: "filter_cancelled" },
};

const TOPUP_FILTERS = {
  p: { status: "pending", labelKey: "filter_pending" },
  a: { status: null, labelKey: "filter_all" },
};

const ADD_STEPS = [
  { key: "name_fa", promptKey: "add_product_started" },
  { key: "name_en", promptKey: "step_name_en" },
  { key: "description_fa", promptKey: "step_desc_fa" },
  { key: "description_en", promptKey: "step_desc_en" },
  { key: "price", promptKey: "step_price" },
  { key: "stock", promptKey: "step_stock" },
  { key: "image_url", promptKey: "step_image" },
];

// ---------------- Home & Stats ----------------

export async function showAdminPanel(env, settings, chatId, lang, sourceMsg = null) {
  const counters = await getAdminCounters(env);
  let title = t(lang, "admin_title");
  if (settings.maintenance_mode === "1") {
    title = `${t(lang, "maintenance_banner")}\n\n${title}`;
  }
  return renderView(env, chatId, sourceMsg, title, adminMenuKeyboard(lang, counters));
}

export async function showAdminStats(env, settings, chatId, lang, sourceMsg = null) {
  const s = await getFullStats(env);
  const cur = esc(currencyLabel(settings, lang));
  const text = t(lang, "stats_text", {
    users: fmtPrice(s.users),
    users_7d: fmtPrice(s.users7d),
    blocked: fmtPrice(s.blocked),
    banned: fmtPrice(s.banned),
    products_active: fmtPrice(s.productsActive),
    products_total: fmtPrice(s.productsTotal),
    orders_total: fmtPrice(s.ordersTotal),
    orders_paid: fmtPrice(s.ordersPaid),
    orders_pending: fmtPrice(s.ordersPending),
    orders_cancelled: fmtPrice(s.ordersCancelled),
    revenue_paid: fmtPrice(s.revenuePaid),
    revenue_pending: fmtPrice(s.revenuePending),
    total_wallet: fmtPrice(s.totalWallet),
    pending_topups: fmtPrice(s.pendingTopups),
    pending_topups_sum: fmtPrice(s.pendingTopupsSum),
    referrals_count: fmtPrice(s.referralsCount),
    referrals_paid: fmtPrice(s.referralsPaid),
    currency: cur,
  });
  const archiveFooter =
    s.archivedOrders > 0 || s.archivedTopups > 0
      ? t(lang, "stats_archive_footer", {
          orders: fmtPrice(s.archivedOrders),
          revenue: fmtPrice(s.archivedRevenue),
          topups: fmtPrice(s.archivedTopups),
          photos: fmtPrice(s.archivedPhotos),
          currency: cur,
        })
      : "";
  return renderView(
    env,
    chatId,
    sourceMsg,
    text + archiveFooter,
    kb([
      [{ text: "🔄", callback_data: "adm:stats" }],
      [{ text: t(lang, "admin_archive_btn"), callback_data: "adm:arc" }],
      [{ text: t(lang, "back"), callback_data: "menu:admin" }],
    ])
  );
}

// ---------------- Products CRUD ----------------

async function showAdminProducts(env, settings, chatId, lang, page = 0, sourceMsg = null) {
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countProducts(env, { activeOnly: false });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const products = await listProducts(env, { activeOnly: false, limit: pageSize, offset: safePage * pageSize });

  if (!products.length) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "no_admin_products"),
      kb([
        [{ text: t(lang, "admin_add_product"), callback_data: "adm:add" }],
        [{ text: t(lang, "back"), callback_data: "menu:admin" }],
      ])
    );
  }

  const rows = products.map((p) => {
    const icon = p.is_active ? (p.stock > 0 ? "✅" : "⚠️") : "🚫";
    const catIcon = p.category_id && p.cat_icon ? `${p.cat_icon} ` : "";
    return [
      {
        text: `${icon} ${catIcon}#${p.id} ${truncate(productName(p, lang), 24)} — ${fmtPrice(p.price)} (${p.stock})`,
        callback_data: `adm:p:${p.id}`,
      },
    ];
  });

  const nav = paginationRow(safePage, totalPages, "adm:prods:");
  if (nav) rows.push(nav);
  rows.push([
    { text: t(lang, "admin_add_product"), callback_data: "adm:add" },
    { text: t(lang, "admin_categories_btn"), callback_data: "adm:cats:0" },
  ]);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);

  return renderView(env, chatId, sourceMsg, t(lang, "manage_products_title", { total }), kb(rows));
}

async function showAdminProductDetail(env, settings, chatId, lang, productId, sourceMsg = null) {
  const p = await getProduct(env, productId);
  if (!p) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "product_not_found"),
      kb([[{ text: t(lang, "back"), callback_data: "adm:prods:0" }]])
    );
  }

  const cur = esc(currencyLabel(settings, lang));
  const minQty = Math.max(1, Number(p.min_qty) || 1);
  const durOn = Number(p.duration_enabled) === 1;
  const durDays = Math.max(1, Math.min(30, Number(p.duration_days) || 30));
  const catTextRaw = p.category_id && (p.cat_name_fa || p.cat_name_en)
    ? `${p.cat_icon || "📂"} ${lang === "en" ? p.cat_name_en || p.cat_name_fa : p.cat_name_fa || p.cat_name_en}${Number(p.cat_is_active) === 1 ? "" : " (🚫)"}`
    : t(lang, "cat_none_label");
  const text = t(lang, "admin_prod_detail", {
    id: p.id,
    status: p.is_active ? t(lang, "active_label") : t(lang, "inactive_label"),
    category: esc(catTextRaw),
    name_fa: esc(p.name_fa || "—"),
    name_en: esc(p.name_en || "—"),
    price: fmtPrice(p.price),
    currency: cur,
    stock: fmtPrice(p.stock),
    min_qty: fmtPrice(minQty),
    duration_status: t(lang, durOn ? "duration_status_on" : "duration_status_off", { days: durDays }),
    has_image: p.image_url ? t(lang, "has_image_yes") : t(lang, "has_image_no"),
    desc_fa: esc(truncate(p.description_fa || "—", 300)),
    desc_en: esc(truncate(p.description_en || "—", 300)),
  });

  const rows = [
    [
      { text: t(lang, "edit_name_fa"), callback_data: `adm:pe:${p.id}:nf` },
      { text: t(lang, "edit_name_en"), callback_data: `adm:pe:${p.id}:ne` },
    ],
    [
      { text: t(lang, "edit_desc_fa"), callback_data: `adm:pe:${p.id}:df` },
      { text: t(lang, "edit_desc_en"), callback_data: `adm:pe:${p.id}:de` },
    ],
    [
      { text: t(lang, "edit_price"), callback_data: `adm:pe:${p.id}:pr` },
      { text: t(lang, "edit_stock"), callback_data: `adm:pe:${p.id}:st` },
      { text: t(lang, "edit_image"), callback_data: `adm:pe:${p.id}:im` },
    ],
    [{ text: t(lang, "edit_product_cat_btn", { name: truncate(catTextRaw, 24) }), callback_data: `adm:pcat:${p.id}` }],
    [
      { text: `${t(lang, "edit_min_qty")} (${minQty})`, callback_data: `adm:pe:${p.id}:mq` },
      {
        text: t(lang, durOn ? "btn_duration_on" : "btn_duration_off", { days: durDays }),
        callback_data: `adm:pdtog:${p.id}`,
      },
    ],
    [{ text: t(lang, "edit_duration_days"), callback_data: `adm:pe:${p.id}:dd` }],
    [
      {
        text: p.is_active ? t(lang, "toggle_deactivate") : t(lang, "toggle_activate"),
        callback_data: `adm:ptog:${p.id}`,
      },
      { text: t(lang, "delete_product_btn"), callback_data: `adm:pdel:${p.id}` },
    ],
    [{ text: t(lang, "back"), callback_data: "adm:prods:0" }],
  ];

  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

async function showProductCategoryPicker(env, chatId, lang, productId, sourceMsg = null) {
  const p = await getProduct(env, productId);
  if (!p) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "product_not_found"),
      kb([[{ text: t(lang, "back"), callback_data: "adm:prods:0" }]])
    );
  }
  const cats = await listCategories(env, { activeOnly: false, limit: MAX_CATEGORIES + 20, offset: 0 });
  const rows = [];
  for (const c of cats) {
    const selected = Number(p.category_id) === Number(c.id);
    const statusTag = Number(c.is_active) === 1 ? "" : " 🚫";
    rows.push([
      {
        text: `${selected ? "✅ " : ""}${c.icon || "📂"} ${truncate(categoryName(c, lang), 26)}${statusTag}`,
        callback_data: `adm:pcats:${p.id}:${c.id}`,
      },
    ]);
  }
  rows.push([
    {
      text: `${!p.category_id ? "✅ " : ""}📦 ${t(lang, "cat_none_label")}`,
      callback_data: `adm:pcats:${p.id}:0`,
    },
  ]);
  if (!cats.length) {
    rows.push([{ text: t(lang, "admin_categories_btn"), callback_data: "adm:cats:0" }]);
  }
  rows.push([{ text: t(lang, "back"), callback_data: `adm:p:${p.id}` }]);
  return renderView(
    env,
    chatId,
    sourceMsg,
    t(lang, "pick_product_cat_title", { id: p.id, product: esc(productName(p, lang)) }),
    kb(rows)
  );
}

// ---------------- Categories (Shop Sections) ----------------

async function showAdminCategories(env, settings, chatId, lang, page = 0, sourceMsg = null) {
  const pageSize = Math.max(getPageSize(settings), 8);
  const [total, active] = await Promise.all([
    countCategories(env, { activeOnly: false }),
    countCategories(env, { activeOnly: true }),
  ]);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const cats = await listCategories(env, { activeOnly: false, limit: pageSize, offset: safePage * pageSize });

  const mode = active > 0 ? t(lang, "shop_mode_multi", { active }) : t(lang, "shop_mode_single");
  const header = t(lang, "admin_cats_title", { active, total, mode });

  const rows = [
    [{ text: t(lang, "btn_set_cat_count", { active }), callback_data: "adm:catcnt" }],
    [{ text: t(lang, "btn_add_cat"), callback_data: "adm:catadd" }],
  ];

  if (!cats.length) {
    rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
    return renderView(env, chatId, sourceMsg, `${header}\n\n${t(lang, "admin_cats_empty")}`, kb(rows));
  }

  for (const c of cats) {
    const st = Number(c.is_active) === 1 ? "✅" : "🚫";
    rows.push([
      {
        text: `${st} ${c.icon || "📂"} ${truncate(categoryName(c, lang), 24)} (${c.product_count || 0})`,
        callback_data: `adm:cat:${c.id}`,
      },
    ]);
  }

  const nav = paginationRow(safePage, totalPages, "adm:cats:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
  return renderView(env, chatId, sourceMsg, header, kb(rows));
}

async function showAdminCategoryDetail(env, chatId, lang, categoryId, sourceMsg = null) {
  const c = await getCategory(env, categoryId);
  if (!c) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "cat_not_found"),
      kb([[{ text: t(lang, "back"), callback_data: "adm:cats:0" }]])
    );
  }
  const active = Number(c.is_active) === 1;
  const text = t(lang, "cat_detail_text", {
    id: c.id,
    status: active ? t(lang, "active_label") : t(lang, "inactive_label"),
    icon: esc(c.icon || "📂"),
    name_fa: esc(c.name_fa || "—"),
    name_en: esc(c.name_en || "—"),
    sort_order: c.sort_order ?? 0,
    total_prods: c.product_count || 0,
    active_prods: c.active_product_count || 0,
  });

  const rows = [
    [
      { text: t(lang, "edit_name_fa"), callback_data: `adm:cate:${c.id}:nf` },
      { text: t(lang, "edit_name_en"), callback_data: `adm:cate:${c.id}:ne` },
    ],
    [
      { text: t(lang, "cat_edit_icon"), callback_data: `adm:cate:${c.id}:ic` },
      { text: t(lang, "cat_edit_sort"), callback_data: `adm:cate:${c.id}:so` },
    ],
    [{ text: t(lang, "cat_view_prods_btn", { count: c.product_count || 0 }), callback_data: `adm:catp:${c.id}:0` }],
    [
      {
        text: active ? t(lang, "toggle_deactivate") : t(lang, "toggle_activate"),
        callback_data: `adm:cattog:${c.id}`,
      },
      { text: t(lang, "cat_delete_btn"), callback_data: `adm:catdel:${c.id}` },
    ],
    [{ text: t(lang, "back"), callback_data: "adm:cats:0" }],
  ];
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

async function showAdminCategoryProducts(env, settings, chatId, lang, categoryId, page = 0, sourceMsg = null) {
  const c = await getCategory(env, categoryId);
  if (!c) return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countProducts(env, { activeOnly: false, categoryId: c.id });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const items = await listProducts(env, {
    activeOnly: false,
    categoryId: c.id,
    limit: pageSize,
    offset: safePage * pageSize,
  });
  const title = t(lang, "cat_prods_title", {
    icon: esc(c.icon || "📂"),
    name: esc(categoryName(c, lang)),
    total,
  });

  const rows = [];
  if (!items.length) {
    rows.push([{ text: t(lang, "admin_products"), callback_data: "adm:prods:0" }]);
    rows.push([{ text: t(lang, "back"), callback_data: `adm:cat:${c.id}` }]);
    return renderView(env, chatId, sourceMsg, `${title}\n\n${t(lang, "cat_prods_empty")}`, kb(rows));
  }

  for (const p of items) {
    const ic = Number(p.is_active) === 1 ? "✅" : "🚫";
    rows.push([
      {
        text: `${ic} #${p.id} ${truncate(productName(p, lang), 24)} — ${fmtPrice(p.price)}`,
        callback_data: `adm:p:${p.id}`,
      },
    ]);
  }
  const nav = paginationRow(safePage, totalPages, `adm:catp:${c.id}:`);
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: `adm:cat:${c.id}` }]);
  return renderView(env, chatId, sourceMsg, title, kb(rows));
}

// ---------------- Orders Management ----------------

async function showAdminOrders(env, settings, chatId, lang, filterCode = "a", page = 0, sourceMsg = null) {
  const f = ORDER_FILTERS[filterCode] || ORDER_FILTERS.a;
  const code = filterCode in ORDER_FILTERS ? filterCode : "a";
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countOrders(env, f.status);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const orders = await listOrders(env, { status: f.status, limit: pageSize, offset: safePage * pageSize });

  const filterRow = Object.entries(ORDER_FILTERS).map(([k, info]) => ({
    text: (k === code ? "• " : "") + t(lang, info.labelKey),
    callback_data: `adm:ords:${k}:0`,
  }));

  const rows = [filterRow];
  if (!orders.length) {
    rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
    return renderView(
      env,
      chatId,
      sourceMsg,
      `${t(lang, "admin_orders_title", { filter: t(lang, f.labelKey), total })}\n\n${t(lang, "no_orders")}`,
      kb(rows)
    );
  }

  const iconMap = { pending: "⏳", paid: "✅", cancelled: "❌" };
  for (const o of orders) {
    const ic = o.status === "paid" && (o.delivery_count || 0) > 0 ? "📬" : iconMap[o.status] || "⏳";
    const unitTag = (o.vpn_months || 0) > 0
      ? ` ${t(lang, "vpn_order_short_unlimited", { months: o.vpn_months, users: o.vpn_users })}`
      : (o.vpn_gb || 0) > 0 ? ` ${o.vpn_gb}G/${o.duration_days}d` : ` ×${o.quantity || 1}`;
    rows.push([
      {
        text: `${ic} #${o.id} ${truncate(productName(o, lang), 18)}${unitTag} — ${fmtPrice(o.total_price)}`,
        callback_data: `adm:o:${o.id}`,
      },
    ]);
  }

  const nav = paginationRow(safePage, totalPages, `adm:ords:${code}:`);
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);

  return renderView(
    env,
    chatId,
    sourceMsg,
    t(lang, "admin_orders_title", { filter: t(lang, f.labelKey), total }),
    kb(rows)
  );
}

async function showAdminOrderDetail(env, settings, chatId, lang, orderId, sourceMsg = null) {
  const o = await getOrder(env, orderId);
  if (!o) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "unknown_action"),
      kb([[{ text: t(lang, "back"), callback_data: "adm:ords:a:0" }]])
    );
  }
  const cur = esc(currencyLabel(settings, lang));
  const delivCount = o.delivery_count || 0;
  const deliveryLine =
    delivCount > 0
      ? t(lang, "order_delivered_line", { count: delivCount, date: formatShortDate(o.delivered_at || o.updated_at) })
      : "";
  const receiptLine = o.payment_method === "manual"
    ? t(lang, o.receipt_file_id || o.receipt_text ? "order_receipt_sent_status" : "order_receipt_missing_status") +
      (o.receipt_text ? `: ${esc(truncate(o.receipt_text, 200))}` : "")
    : "";
  const text = t(lang, "admin_order_detail", {
    id: o.id,
    status: statusLabel(lang, o.status),
    customer: userLink(o.user_id, o.first_name, o.username),
    user_id: o.user_id,
    product: esc(productName(o, lang)),
    qty: o.quantity || 1,
    duration_line: (o.vpn_months || 0) > 0
      ? `\n${t(lang, "vpn_month_users_line", { months: t(lang, "vpn_month_unit", { months: o.vpn_months }), users: o.vpn_users })}`
      : ((o.vpn_gb || 0) > 0 ? `\n${t(lang, "vpn_order_gb_line", { gb: o.vpn_gb })}` : "") +
        ((o.duration_days || 0) > 0 ? `\n${t(lang, "product_duration_line", { days: o.duration_days })}` : ""),
    price: fmtPrice(o.total_price),
    currency: cur,
    method: payMethodLabel(lang, o.payment_method),
    date: formatShortDate(o.created_at),
    delivery_line: deliveryLine,
    receipt_line: receiptLine,
    refund_line: o.refunded ? t(lang, "order_refunded_line") : "",
  });

  const isArchived = Number(o.is_archived) === 1;
  const archiveBanner = isArchived
    ? t(lang, "archive_item_banner", {
        batch: o.archive_batch_id || "—",
        date: formatShortDate(o.archived_at || o.updated_at),
      })
    : "";
  const rows = [];
  if (o.receipt_file_id) {
    rows.push([{ text: t(lang, "admin_view_receipt_btn"), callback_data: `adm:orp:${o.id}` }]);
  }
  rows.push([{ text: t(lang, "btn_delete_order_permanent"), callback_data: `adm:orderdel:${o.id}:0:0` }]);
  if (isArchived) {
    if (o.status === "paid") {
      rows.push([
        {
          text: t(lang, delivCount > 0 ? "btn_deliver_more" : "btn_deliver_order"),
          callback_data: `adm:odel:${o.id}`,
        },
      ]);
    }
    if (o.archive_batch_id) {
      rows.push([{ text: `📁 #${o.archive_batch_id}`, callback_data: `adm:arcbd:${o.archive_batch_id}` }]);
    }
  } else if (o.status === "pending") {
    rows.push([{ text: t(lang, "btn_approve_and_deliver"), callback_data: `adm:opayd:${o.id}` }]);
    rows.push([{ text: t(lang, "btn_approve_order"), callback_data: `adm:opay:${o.id}` }]);
    rows.push([{ text: t(lang, "btn_cancel_order"), callback_data: `adm:ocan:${o.id}` }]);
  } else if (o.status === "paid") {
    rows.push([
      {
        text: t(lang, delivCount > 0 ? "btn_deliver_more" : "btn_deliver_order"),
        callback_data: `adm:odel:${o.id}`,
      },
    ]);
    if (!o.refunded && o.total_price > 0) {
      rows.push([{ text: t(lang, "btn_cancel_refund"), callback_data: `adm:ocanr:${o.id}` }]);
    }
    rows.push([{ text: t(lang, "btn_cancel_no_refund"), callback_data: `adm:ocann:${o.id}` }]);
  }
  rows.push([
    { text: "👤", callback_data: `adm:u:${o.user_id}` },
    { text: t(lang, "back"), callback_data: isArchived ? "adm:arco:0:0" : "adm:ords:a:0" },
  ]);

  return renderView(env, chatId, sourceMsg, archiveBanner + text, kb(rows));
}

// ---------------- Top-Up Requests ----------------

async function showAdminTopups(env, settings, chatId, lang, filterCode = "p", page = 0, sourceMsg = null) {
  const f = TOPUP_FILTERS[filterCode] || TOPUP_FILTERS.p;
  const code = filterCode in TOPUP_FILTERS ? filterCode : "p";
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countTopupRequests(env, f.status);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const items = await listTopupRequests(env, { status: f.status, limit: pageSize, offset: safePage * pageSize });
  const cur = currencyLabel(settings, lang);

  const filterRow = Object.entries(TOPUP_FILTERS).map(([k, info]) => ({
    text: (k === code ? "• " : "") + t(lang, info.labelKey),
    callback_data: `adm:tops:${k}:0`,
  }));

  const rows = [filterRow];
  if (!items.length) {
    rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
    return renderView(
      env,
      chatId,
      sourceMsg,
      `${t(lang, "admin_topups_title", { filter: t(lang, f.labelKey), total })}\n\n${t(lang, "no_topups")}`,
      kb(rows)
    );
  }

  const iconMap = { pending: "⏳", approved: "✅", rejected: "❌" };
  for (const r of items) {
    const ic = iconMap[r.status] || "⏳";
    rows.push([
      {
        text: `${ic} #${r.id} ${truncate(r.first_name || String(r.user_id), 16)} — ${fmtPrice(r.amount)} ${cur}`,
        callback_data: `adm:t:${r.id}`,
      },
    ]);
  }

  const nav = paginationRow(safePage, totalPages, `adm:tops:${code}:`);
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);

  return renderView(
    env,
    chatId,
    sourceMsg,
    t(lang, "admin_topups_title", { filter: t(lang, f.labelKey), total }),
    kb(rows)
  );
}

async function showAdminTopupDetail(env, settings, chatId, lang, topupId, sourceMsg = null) {
  const req = await getTopupRequest(env, topupId);
  if (!req) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "unknown_action"),
      kb([[{ text: t(lang, "back"), callback_data: "adm:tops:p:0" }]])
    );
  }
  const cur = esc(currencyLabel(settings, lang));
  const text = t(lang, "admin_topup_detail", {
    id: req.id,
    status: t(lang, `topup_status_${req.status || "pending"}`),
    customer: userLink(req.user_id, req.first_name, req.username),
    user_id: req.user_id,
    amount: fmtPrice(req.amount),
    currency: cur,
    receipt: req.receipt_text ? esc(truncate(req.receipt_text, 400)) : req.receipt_file_id ? "📸" : "—",
    date: formatShortDate(req.created_at),
  });

  const isArchived = Number(req.is_archived) === 1;
  const archiveBanner = isArchived
    ? t(lang, "archive_item_banner", {
        batch: req.archive_batch_id || "—",
        date: formatShortDate(req.archived_at || req.created_at),
      })
    : "";
  const fullText = archiveBanner + text;
  const rows = [[{ text: t(lang, "btn_delete_topup_permanent"), callback_data: `adm:topdel:${req.id}` }]];
  if (req.receipt_file_id || req.receipt_text) {
    rows.push([{ text: t(lang, "btn_delete_receipt"), callback_data: `adm:trdel:${req.id}` }]);
  }
  if (isArchived) {
    if (req.status === "approved") {
      rows.push([{ text: t(lang, "btn_send_user_file"), callback_data: `adm:usend:${req.user_id}:t:${req.id}` }]);
    }
    if (req.archive_batch_id) {
      rows.push([{ text: `📁 #${req.archive_batch_id}`, callback_data: `adm:arcbd:${req.archive_batch_id}` }]);
    }
  } else if (req.status === "pending") {
    rows.push([{ text: t(lang, "btn_approve_topup_deliver"), callback_data: `adm:tappd:${req.id}` }]);
    rows.push([
      { text: t(lang, "btn_approve_topup"), callback_data: `adm:tapp:${req.id}` },
      { text: t(lang, "btn_reject_topup"), callback_data: `adm:trej:${req.id}` },
    ]);
  } else if (req.status === "approved") {
    rows.push([{ text: t(lang, "btn_send_user_file"), callback_data: `adm:usend:${req.user_id}:t:${req.id}` }]);
  }
  rows.push([
    { text: "👤", callback_data: `adm:u:${req.user_id}` },
    { text: t(lang, "back"), callback_data: isArchived ? "adm:arct:0:0" : "adm:tops:p:0" },
  ]);

  if (req.receipt_file_id) {
    const caption = fullText.length <= 1020 ? fullText : archiveBanner + t(lang, "admin_topup_detail", {
      id: req.id,
      status: t(lang, `topup_status_${req.status || "pending"}`),
      customer: userLink(req.user_id, req.first_name, req.username),
      user_id: req.user_id,
      amount: fmtPrice(req.amount),
      currency: cur,
      receipt: req.receipt_text ? esc(truncate(req.receipt_text, 180)) : "📸",
      date: formatShortDate(req.created_at),
    });
    return renderPhotoView(env, chatId, sourceMsg, req.receipt_file_id, caption, fullText, kb(rows));
  }
  return renderView(env, chatId, sourceMsg, fullText, kb(rows));
}

// ---------------- Archive & Reset ----------------

const ARCHIVE_SCOPES = {
  b: { scope: "both", labelKey: "archive_scope_both" },
  o: { scope: "orders", labelKey: "archive_scope_orders" },
  t: { scope: "topups", labelKey: "archive_scope_topups" },
};

function archiveScopeLabel(lang, scope) {
  if (scope === "orders") return t(lang, "archive_scope_orders");
  if (scope === "topups") return t(lang, "archive_scope_topups");
  return t(lang, "archive_scope_both");
}

async function showArchiveHub(env, settings, chatId, lang, sourceMsg = null) {
  const s = await getArchiveSummary(env);
  const cur = esc(currencyLabel(settings, lang));
  const text = t(lang, "archive_hub_text", {
    act_orders: fmtPrice(s.activeOrders),
    act_topups: fmtPrice(s.activeTopups),
    act_photos: fmtPrice(s.activePhotos),
    batches: fmtPrice(s.batchesCount),
    arc_orders: fmtPrice(s.archivedOrders),
    arc_ord_sum: fmtPrice(s.archivedPaidSum),
    arc_topups: fmtPrice(s.archivedTopups),
    arc_top_sum: fmtPrice(s.archivedApprovedSum),
    arc_photos: fmtPrice(s.archivedPhotos),
    currency: cur,
  });

  const rows = [
    [{ text: t(lang, "archive_reset_both_btn"), callback_data: "adm:arcr:b" }],
    [
      { text: t(lang, "archive_reset_orders_btn"), callback_data: "adm:arcr:o" },
      { text: t(lang, "archive_reset_topups_btn"), callback_data: "adm:arcr:t" },
    ],
    [{ text: t(lang, "archive_batches_btn", { count: fmtPrice(s.batchesCount) }), callback_data: "adm:arcb:0" }],
    [
      { text: t(lang, "archive_all_orders_btn", { count: fmtPrice(s.archivedOrders) }), callback_data: "adm:arco:0:0" },
      { text: t(lang, "archive_all_topups_btn", { count: fmtPrice(s.archivedTopups) }), callback_data: "adm:arct:0:0" },
    ],
    [{ text: t(lang, "archive_photos_btn", { count: fmtPrice(s.archivedPhotos) }), callback_data: "adm:arcp:0" }],
    ...(s.archivedOrders > 0 || s.archivedTopups > 0
      ? [[{ text: t(lang, "archive_delete_all_btn"), callback_data: "adm:arcdelall" }]]
      : []),
    ...(s.activeOrders > 0 || s.archivedOrders > 0
      ? [[{ text: t(lang, "archive_delete_orders_btn"), callback_data: "adm:orderwipe" }]]
      : []),
    [{ text: t(lang, "back"), callback_data: "menu:admin" }],
  ];
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

async function showArchiveConfirm(env, chatId, lang, scopeCode, sourceMsg = null) {
  const spec = ARCHIVE_SCOPES[scopeCode] || ARCHIVE_SCOPES.b;
  const s = await getArchiveSummary(env);
  const lines = [];
  if (spec.scope === "both" || spec.scope === "orders") {
    lines.push(`• 📦 <b>${fmtPrice(s.activeOrders)}</b>`);
  }
  if (spec.scope === "both" || spec.scope === "topups") {
    lines.push(`• 💳 <b>${fmtPrice(s.activeTopups)}</b> (📸 <b>${fmtPrice(s.activePhotos)}</b>)`);
  }
  const text = t(lang, "archive_confirm_text", {
    scope: t(lang, spec.labelKey),
    summary: lines.join("\n"),
  });
  return renderView(
    env,
    chatId,
    sourceMsg,
    text,
    kb([
      [{ text: t(lang, "archive_confirm_btn"), callback_data: `adm:arcrc:${scopeCode}` }],
      [{ text: t(lang, "cancel"), callback_data: "adm:arc" }],
    ])
  );
}

async function showArchiveBatches(env, settings, chatId, lang, page = 0, sourceMsg = null) {
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countArchiveBatches(env);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const batches = await listArchiveBatches(env, { limit: pageSize, offset: safePage * pageSize });

  const rows = [];
  if (!batches.length) {
    rows.push([{ text: t(lang, "back"), callback_data: "adm:arc" }]);
    return renderView(
      env,
      chatId,
      sourceMsg,
      `${t(lang, "archive_batches_title", { total })}\n\n${t(lang, "archive_batches_empty")}`,
      kb(rows)
    );
  }

  for (const b of batches) {
    const photoTag = b.receipt_photos_count > 0 ? ` 📸${b.receipt_photos_count}` : "";
    rows.push([
      {
        text: `📁 #${b.id} • ${formatShortDate(b.created_at)} — 📦${b.orders_count} | 💳${b.topups_count}${photoTag}`,
        callback_data: `adm:arcbd:${b.id}`,
      },
    ]);
  }
  const nav = paginationRow(safePage, totalPages, "adm:arcb:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "adm:arc" }]);
  return renderView(env, chatId, sourceMsg, t(lang, "archive_batches_title", { total }), kb(rows));
}

async function showArchiveBatchDetail(env, settings, chatId, lang, batchId, sourceMsg = null) {
  const b = await getArchiveBatch(env, batchId);
  if (!b) return showArchiveBatches(env, settings, chatId, lang, 0, sourceMsg);
  const cur = esc(currencyLabel(settings, lang));
  const text = t(lang, "archive_batch_detail", {
    id: b.id,
    date: formatShortDate(b.created_at),
    scope: archiveScopeLabel(lang, b.scope),
    orders: fmtPrice(b.orders_count),
    paid_c: fmtPrice(b.orders_paid_count),
    paid_sum: fmtPrice(b.orders_paid_sum),
    topups: fmtPrice(b.topups_count),
    app_c: fmtPrice(b.topups_approved_count),
    app_sum: fmtPrice(b.topups_approved_sum),
    photos: fmtPrice(b.receipt_photos_count),
    currency: cur,
  });

  const rows = [];
  if (b.orders_count > 0) {
    rows.push([{ text: t(lang, "archive_all_orders_btn", { count: fmtPrice(b.orders_count) }), callback_data: `adm:arco:${b.id}:0` }]);
  }
  if (b.topups_count > 0) {
    rows.push([{ text: t(lang, "archive_all_topups_btn", { count: fmtPrice(b.topups_count) }), callback_data: `adm:arct:${b.id}:0` }]);
  }
  rows.push([{ text: t(lang, "archive_restore_batch_btn"), callback_data: `adm:arcu:${b.id}` }]);
  if (b.orders_count > 0 || b.topups_count > 0) {
    rows.push([{ text: t(lang, "archive_delete_batch_btn"), callback_data: `adm:arcdel:${b.id}` }]);
  }
  rows.push([{ text: t(lang, "back"), callback_data: "adm:arcb:0" }]);
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

async function showArchivedOrders(env, settings, chatId, lang, batchId = 0, page = 0, sourceMsg = null) {
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countArchivedOrders(env, { batchId });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const orders = await listArchivedOrders(env, { batchId, limit: pageSize, offset: safePage * pageSize });
  const tag = batchId > 0 ? ` (#${batchId})` : "";
  const backCb = batchId > 0 ? `adm:arcbd:${batchId}` : "adm:arc";

  const rows = [];
  if (!orders.length) {
    rows.push([{ text: t(lang, "back"), callback_data: backCb }]);
    return renderView(
      env,
      chatId,
      sourceMsg,
      `${t(lang, "archive_orders_title", { tag, total })}\n\n${t(lang, "archive_orders_empty")}`,
      kb(rows)
    );
  }

  const iconMap = { pending: "⏳", paid: "✅", cancelled: "❌" };
  for (const o of orders) {
    const ic = o.status === "paid" && (o.delivery_count || 0) > 0 ? "📬" : iconMap[o.status] || "⏳";
    const unitTag = (o.vpn_months || 0) > 0
      ? ` ${t(lang, "vpn_order_short_unlimited", { months: o.vpn_months, users: o.vpn_users })}`
      : (o.vpn_gb || 0) > 0 ? ` ${o.vpn_gb}G/${o.duration_days}d` : ` ×${o.quantity || 1}`;
    rows.push([
      {
        text: `${ic} #${o.id} ${truncate(productName(o, lang), 18)}${unitTag} — ${fmtPrice(o.total_price)}`,
        callback_data: `adm:ao:${o.id}:${batchId}:${safePage}`,
      },
    ]);
  }
  const nav = paginationRow(safePage, totalPages, `adm:arco:${batchId}:`);
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: backCb }]);
  return renderView(env, chatId, sourceMsg, t(lang, "archive_orders_title", { tag, total }), kb(rows));
}

async function showArchivedOrderDetail(env, settings, chatId, lang, orderId, batchId = 0, page = 0, sourceMsg = null) {
  const o = await getOrder(env, orderId);
  const backCb = `adm:arco:${batchId}:${page}`;
  if (!o) {
    return renderView(env, chatId, sourceMsg, t(lang, "unknown_action"), kb([[{ text: t(lang, "back"), callback_data: backCb }]]));
  }
  const cur = esc(currencyLabel(settings, lang));
  const delivCount = o.delivery_count || 0;
  const deliveryLine =
    delivCount > 0
      ? t(lang, "order_delivered_line", { count: delivCount, date: formatShortDate(o.delivered_at || o.updated_at) })
      : "";
  const banner = t(lang, "archive_item_banner", {
    batch: o.archive_batch_id || "—",
    date: formatShortDate(o.archived_at || o.updated_at),
  });
  const text =
    banner +
    t(lang, "admin_order_detail", {
      id: o.id,
      status: statusLabel(lang, o.status),
      customer: userLink(o.user_id, o.first_name, o.username),
      user_id: o.user_id,
      product: esc(productName(o, lang)),
      qty: o.quantity || 1,
      duration_line: (o.vpn_months || 0) > 0
        ? `\n${t(lang, "vpn_month_users_line", { months: t(lang, "vpn_month_unit", { months: o.vpn_months }), users: o.vpn_users })}`
        : ((o.vpn_gb || 0) > 0 ? `\n${t(lang, "vpn_order_gb_line", { gb: o.vpn_gb })}` : "") +
          ((o.duration_days || 0) > 0 ? `\n${t(lang, "product_duration_line", { days: o.duration_days })}` : ""),
      price: fmtPrice(o.total_price),
      currency: cur,
      method: payMethodLabel(lang, o.payment_method),
      date: formatShortDate(o.created_at),
      delivery_line: deliveryLine,
      refund_line: o.refunded ? t(lang, "order_refunded_line") : "",
    });

  const rows = [[{
    text: t(lang, "btn_delete_order_permanent"),
    callback_data: `adm:orderdel:${o.id}:${batchId}:${page}`,
  }]];
  if (o.receipt_file_id) {
    rows.push([{ text: t(lang, "admin_view_receipt_btn"), callback_data: `adm:orp:${o.id}` }]);
  }
  if (o.status === "paid") {
    rows.push([
      {
        text: t(lang, delivCount > 0 ? "btn_deliver_more" : "btn_deliver_order"),
        callback_data: `adm:odel:${o.id}`,
      },
    ]);
  }
  rows.push([
    { text: "👤", callback_data: `adm:u:${o.user_id}` },
    { text: t(lang, "back"), callback_data: backCb },
  ]);
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

async function showArchivedTopups(
  env,
  settings,
  chatId,
  lang,
  { batchId = 0, photosOnly = false, page = 0 } = {},
  sourceMsg = null
) {
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countArchivedTopups(env, { batchId, photosOnly });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const items = await listArchivedTopups(env, { batchId, photosOnly, limit: pageSize, offset: safePage * pageSize });
  const cur = currencyLabel(settings, lang);
  const tag = batchId > 0 ? ` (#${batchId})` : "";
  const title = photosOnly
    ? t(lang, "archive_photos_title", { total })
    : t(lang, "archive_topups_title", { tag, total });
  const backCb = batchId > 0 ? `adm:arcbd:${batchId}` : "adm:arc";
  const srcCode = photosOnly ? "p" : String(batchId);

  const rows = [];
  if (!items.length) {
    rows.push([{ text: t(lang, "back"), callback_data: backCb }]);
    return renderView(env, chatId, sourceMsg, `${title}\n\n${t(lang, "archive_topups_empty")}`, kb(rows));
  }

  const iconMap = { pending: "⏳", approved: "✅", rejected: "❌" };
  for (const r of items) {
    const ic = iconMap[r.status] || "⏳";
    const pic = r.receipt_file_id ? "📸 " : "";
    rows.push([
      {
        text: `${ic} ${pic}#${r.id} ${truncate(r.first_name || String(r.user_id), 14)} — ${fmtPrice(r.amount)} ${cur}`,
        callback_data: `adm:at:${r.id}:${srcCode}:${safePage}`,
      },
    ]);
  }
  const nav = paginationRow(safePage, totalPages, photosOnly ? "adm:arcp:" : `adm:arct:${batchId}:`);
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: backCb }]);
  return renderView(env, chatId, sourceMsg, title, kb(rows));
}

async function showArchivedTopupDetail(env, settings, chatId, lang, topupId, srcCode = "0", page = 0, sourceMsg = null) {
  const req = await getTopupRequest(env, topupId);
  const backCb = srcCode === "p" ? `adm:arcp:${page}` : `adm:arct:${parsePage(srcCode)}:${page}`;
  if (!req) {
    return renderView(env, chatId, sourceMsg, t(lang, "unknown_action"), kb([[{ text: t(lang, "back"), callback_data: backCb }]]));
  }
  const cur = esc(currencyLabel(settings, lang));
  const banner = t(lang, "archive_item_banner", {
    batch: req.archive_batch_id || "—",
    date: formatShortDate(req.archived_at || req.created_at),
  });
  const body = (maxLen) =>
    banner +
    t(lang, "admin_topup_detail", {
      id: req.id,
      status: t(lang, `topup_status_${req.status || "pending"}`),
      customer: userLink(req.user_id, req.first_name, req.username),
      user_id: req.user_id,
      amount: fmtPrice(req.amount),
      currency: cur,
      receipt: req.receipt_text ? esc(truncate(req.receipt_text, maxLen)) : req.receipt_file_id ? "📸" : "—",
      date: formatShortDate(req.created_at),
    });

  const fullText = body(400);
  const rows = [[{ text: t(lang, "btn_delete_topup_permanent"), callback_data: `adm:topdel:${req.id}` }]];
  if (req.receipt_file_id || req.receipt_text) {
    rows.push([{ text: t(lang, "btn_delete_receipt"), callback_data: `adm:trdel:${req.id}` }]);
  }
  if (req.status === "approved") {
    rows.push([{ text: t(lang, "btn_send_user_file"), callback_data: `adm:usend:${req.user_id}:t:${req.id}` }]);
  }
  rows.push([
    { text: "👤", callback_data: `adm:u:${req.user_id}` },
    { text: t(lang, "back"), callback_data: backCb },
  ]);

  if (req.receipt_file_id) {
    const caption = fullText.length <= 1020 ? fullText : body(180);
    return renderPhotoView(env, chatId, sourceMsg, req.receipt_file_id, caption, fullText, kb(rows));
  }
  return renderView(env, chatId, sourceMsg, fullText, kb(rows));
}

// ---------------- Users & Wallet Management ----------------

async function showAdminUsers(env, settings, chatId, lang, page = 0, sourceMsg = null) {
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countUsers(env);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const users = await listUsers(env, { limit: pageSize, offset: safePage * pageSize });

  const rows = [[{ text: t(lang, "btn_search_user"), callback_data: "adm:usearch" }]];
  for (const u of users) {
    const ic = u.is_banned ? "🚫" : u.is_blocked ? "🔇" : "👤";
    const label = u.first_name || (u.username ? `@${u.username}` : String(u.id));
    rows.push([
      {
        text: `${ic} ${truncate(label, 20)} (${u.id}) — 💳 ${fmtPrice(u.wallet_balance || 0)}`,
        callback_data: `adm:u:${u.id}`,
      },
    ]);
  }

  const nav = paginationRow(safePage, totalPages, "adm:usrs:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);

  return renderView(env, chatId, sourceMsg, t(lang, "admin_users_title", { total }), kb(rows));
}

async function showAdminUserDetail(env, settings, chatId, lang, targetId, sourceMsg = null) {
  const u = await getUser(env, targetId);
  if (!u) {
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "search_user_empty"),
      kb([[{ text: t(lang, "back"), callback_data: "adm:usrs:0" }]])
    );
  }
  const stats = await getUserProfileStats(env, u.id);
  const cur = esc(currencyLabel(settings, lang));
  const status = u.is_banned
    ? t(lang, "user_status_banned")
    : u.is_blocked
      ? t(lang, "user_status_blocked")
      : t(lang, "user_status_ok");
  const refStr = stats.referrer
    ? userLink(stats.referrer.id, stats.referrer.first_name, stats.referrer.username)
    : t(lang, "no_referrer");

  const text = t(lang, "admin_user_detail", {
    customer: userLink(u.id, [u.first_name, u.last_name].filter(Boolean).join(" "), u.username),
    id: u.id,
    lang: u.language_code === "en" ? "🇬🇧 EN" : "🇮🇷 FA",
    status,
    referrer: refStr,
    joined: formatShortDate(u.created_at),
    last_seen: formatShortDate(u.last_seen_at),
    balance: fmtPrice(u.wallet_balance || 0),
    currency: cur,
    orders_count: stats.ordersCount,
    spent: fmtPrice(stats.totalSpent),
    ref_count: stats.refCount,
    ref_earned: fmtPrice(stats.refEarned),
  });

  const rows = [
    [
      { text: t(lang, "btn_credit_wallet"), callback_data: `adm:uadd:${u.id}` },
      { text: t(lang, "btn_debit_wallet"), callback_data: `adm:usub:${u.id}` },
    ],
    [{ text: t(lang, "btn_send_user_file"), callback_data: `adm:usend:${u.id}:u:0` }],
    [{ text: t(lang, "btn_user_tx"), callback_data: `adm:utx:${u.id}:0` }],
  ];
  if (!isAdmin(u.id, env)) {
    rows.push([{ text: t(lang, "btn_delete_user"), callback_data: `adm:udel:${u.id}` }]);
  }
  if (!isAdmin(u.id, env)) {
    rows.push([
      {
        text: u.is_banned ? t(lang, "btn_unban_user") : t(lang, "btn_ban_user"),
        callback_data: `adm:uban:${u.id}`,
      },
    ]);
  }
  rows.push([{ text: t(lang, "back"), callback_data: "adm:usrs:0" }]);

  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

async function showAdminUserTransactions(env, settings, chatId, lang, targetId, page = 0, sourceMsg = null) {
  const pageSize = Math.max(getPageSize(settings), 6);
  const total = await countWalletTransactions(env, targetId);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const txs = await listWalletTransactions(env, targetId, { limit: pageSize, offset: safePage * pageSize });
  const cur = esc(currencyLabel(settings, lang));

  let text;
  if (!txs.length) {
    text = t(lang, "wallet_tx_empty");
  } else {
    const lines = txs.map((tx) => {
      const sign = tx.amount >= 0 ? "+" : "-";
      const note = tx.note ? ` • ${esc(truncate(tx.note, 50))}` : "";
      return `${txTypeLabel(lang, tx.type)}: <b>${sign}${fmtPrice(Math.abs(tx.amount))} ${cur}</b>\n💳 ${fmtPrice(tx.balance_after)} ${cur}${note} • <i>${formatShortDate(tx.created_at)}</i>`;
    });
    text = `📜 <code>${targetId}</code>\n\n${lines.join("\n\n")}`;
  }

  const rows = [];
  const nav = paginationRow(safePage, totalPages, `adm:utx:${targetId}:`);
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: `adm:u:${targetId}` }]);
  return renderView(env, chatId, sourceMsg, text, kb(rows));
}

// ---------------- Dynamic Settings Editor ----------------

async function showSettingsHub(env, chatId, lang, sourceMsg = null) {
  const rows = SETTING_GROUPS.map((g) => [{ text: t(lang, g.labelKey), callback_data: `adm:setg:${g.id}` }]);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
  return renderView(env, chatId, sourceMsg, t(lang, "settings_hub_title"), kb(rows));
}

async function showSettingsGroup(env, settings, chatId, lang, groupId, sourceMsg = null) {
  const group = SETTING_GROUPS.find((g) => g.id === groupId);
  if (!group) return showSettingsHub(env, chatId, lang, sourceMsg);

  const defs = SETTINGS_DEF.filter((d) => d.group === groupId);
  const lines = [`⚙️ <b>${esc(t(lang, group.labelKey))}</b>`, ""];
  const rows = [];

  for (const def of defs) {
    const val = settings[def.key] ?? "";
    const lbl = settingLabel(def, lang);
    if (def.type === "bool") {
      const on = val === "1";
      lines.push(`• ${esc(lbl)}: <b>${on ? "✅ ON" : "❌ OFF"}</b>`);
      rows.push([{ text: `${on ? "✅" : "❌"} ${lbl}`, callback_data: `adm:sett:${def.code}` }]);
    } else {
      const preview = val ? esc(truncate(val.replace(/\s+/g, " "), 40)) : `<i>${t(lang, "setting_default_tag")}</i>`;
      lines.push(`• ${esc(lbl)}: ${preview}`);
      rows.push([{ text: `✏️ ${lbl}`, callback_data: `adm:sete:${def.code}` }]);
    }
  }

  rows.push([{ text: t(lang, "back"), callback_data: "adm:set" }]);
  return renderView(env, chatId, sourceMsg, lines.join("\n"), kb(rows));
}

// ---------------- Manual Product / File Delivery ----------------

async function startDeliverFlow(env, chatId, adminId, lang, sourceMsg, opts) {
  const {
    targetId,
    targetName = "",
    targetUsername = "",
    orderId = null,
    productFa = "",
    productEn = "",
    qty = 1,
    topupId = null,
    backCb = "menu:admin",
  } = opts;

  await setState(env, adminId, "admin_deliver", 0, {
    targetId,
    orderId,
    productFa,
    productEn,
    backCb,
    sentCount: 0,
    headerSent: false,
  });

  const customer = userLink(targetId, targetName, targetUsername);
  const text = orderId
    ? t(lang, "deliver_order_prompt", {
        id: orderId,
        customer,
        user_id: targetId,
        product: esc(productName({ name_fa: productFa, name_en: productEn }, lang)),
        qty,
      })
    : t(lang, "deliver_user_prompt", {
        customer,
        user_id: targetId,
        ref_line: topupId ? t(lang, "deliver_topup_ref_line", { id: topupId }) : "",
      });

  return renderView(env, chatId, sourceMsg, text, kb([[{ text: t(lang, "cancel"), callback_data: "adm:deldone" }]]));
}

async function returnToBackView(env, settings, chatId, lang, backCb, sourceMsg) {
  if (typeof backCb === "string") {
    if (backCb.startsWith("adm:o:")) {
      const id = parsePositiveId(backCb.slice("adm:o:".length));
      if (id) return showAdminOrderDetail(env, settings, chatId, lang, id, sourceMsg);
    }
    if (backCb.startsWith("adm:t:")) {
      const id = parsePositiveId(backCb.slice("adm:t:".length));
      if (id) return showAdminTopupDetail(env, settings, chatId, lang, id, sourceMsg);
    }
    if (backCb.startsWith("adm:u:")) {
      const uid = parsePositiveId(backCb.slice("adm:u:".length));
      if (uid) return showAdminUserDetail(env, settings, chatId, lang, uid, sourceMsg);
    }
  }
  return showAdminPanel(env, settings, chatId, lang, sourceMsg);
}

// ---------------- Safe Batched Broadcast ----------------

async function runBroadcastBatch(env, settings, chatId, adminId, lang, sourceMsg = null) {
  const stateRow = await getState(env, adminId);
  if (!stateRow || stateRow.state !== "broadcast_ready") {
    return renderView(env, chatId, sourceMsg, t(lang, "unknown_action"), adminMenuKeyboard(lang, await getAdminCounters(env)));
  }

  const d = stateRow.data || {};
  const batchIds = await fetchBroadcastBatch(env, {
    afterId: d.afterId || 0,
    excludeId: adminId,
    limit: BROADCAST_BATCH_SIZE,
  });

  let ok = d.ok || 0;
  let fail = d.fail || 0;
  let blocked = d.blocked || 0;
  let lastId = d.afterId || 0;

  // Escape HTML so special chars like `<` or `&` NEVER crash the broadcast
  const safeText = esc(d.text || "");

  for (const uid of batchIds) {
    lastId = uid;
    const res = d.photoFileId
      ? await notifyUserPhoto(env, uid, d.photoFileId, safeText)
      : await notifyUser(env, uid, safeText);
    if (res.ok) ok++;
    else {
      fail++;
      if (res.blocked) blocked++;
    }
  }

  // Check if any recipients remain after lastId
  const nextPeek =
    batchIds.length === BROADCAST_BATCH_SIZE
      ? await fetchBroadcastBatch(env, { afterId: lastId, excludeId: adminId, limit: 1 })
      : [];

  if (nextPeek.length > 0) {
    const remainingRow = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM users WHERE is_blocked = 0 AND is_banned = 0 AND id != ? AND id > ?"
    )
      .bind(adminId, lastId)
      .first();
    const remaining = remainingRow?.c || 1;
    await setState(env, adminId, "broadcast_ready", 1, { ...d, afterId: lastId, ok, fail, blocked });
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "broadcast_progress", { ok, fail, blocked, remaining }),
      kb([
        [{ text: t(lang, "broadcast_continue_btn", { remaining }), callback_data: "adm:bcnext" }],
        [{ text: t(lang, "cancel"), callback_data: "adm:cancel" }],
      ])
    );
  }

  await clearState(env, adminId);
  const counters = await getAdminCounters(env);
  return renderView(env, chatId, sourceMsg, t(lang, "broadcast_done", { ok, fail, blocked }), adminMenuKeyboard(lang, counters));
}

async function showPriceManagement(env, chatId, lang, sourceMsg = null) {
  return renderView(env, chatId, sourceMsg, t(lang, "price_management_title"), kb([
    [{ text: t(lang, "price_products_btn"), callback_data: "adm:prods:0" }],
    [{ text: t(lang, "price_vpn_btn"), callback_data: "adm:prices:vpn" }],
    [{ text: t(lang, "back"), callback_data: "menu:admin" }],
  ]));
}

async function showVpnPriceManagement(env, settings, chatId, lang, sourceMsg = null) {
  const pricing = await loadVpnPricing(env);
  const items = [];
  for (const profile of ["economy", "wireguard", "fullTunnel", "national"]) {
    const key = `volume_${profile}`;
    items.push([key, pricing.volume[profile]]);
  }
  for (let months = 1; months <= 3; months++) {
    for (let users = 1; users <= 3; users++) items.push([`unlimited_${months}_${users}`, pricing.unlimited[months][users]]);
  }
  const rows = items.map(([key, price]) => [{
    text: t(lang, "price_vpn_item", { label: t(lang, `price_label_${key}`), price: `${fmtPrice(price)} ${currencyLabel(settings, lang)}` }),
    callback_data: `adm:pricevpn:${key}`,
  }]);
  rows.push([{ text: t(lang, "price_vpn_servers_btn"), callback_data: "adm:vpn:0" }]);
  rows.push([{ text: t(lang, "back"), callback_data: "adm:prices" }]);
  return renderView(env, chatId, sourceMsg, t(lang, "price_vpn_title"), kb(rows));
}

async function showAdminTestimonials(env, chatId, lang, page = 0, sourceMsg = null) {
  const pageSize = 8;
  const total = await countTestimonials(env);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const items = await listTestimonials(env, { limit: pageSize, offset: safePage * pageSize });
  const rows = [[{ text: t(lang, "testimonial_add_btn"), callback_data: "adm:reviews:add" }]];
  for (const item of items) {
    rows.push([{
      text: `#${item.id} — ${truncate(item.caption || t(lang, "testimonials_menu_btn"), 48)}`,
      callback_data: `adm:review:${item.id}`,
    }]);
  }
  const nav = paginationRow(safePage, totalPages, "adm:reviews:p:");
  if (nav) rows.push(nav);
  rows.push([{ text: t(lang, "back"), callback_data: "menu:admin" }]);
  const body = total ? t(lang, "testimonials_admin_title", { total }) : t(lang, "testimonials_admin_empty");
  return renderView(env, chatId, sourceMsg, body, kb(rows));
}

async function showAdminTestimonial(env, chatId, lang, id, sourceMsg = null) {
  const item = await getTestimonial(env, id);
  if (!item) return showAdminTestimonials(env, chatId, lang, 0, sourceMsg);
  const caption = `${t(lang, "testimonials_gallery_title")}\n#${item.id}${item.caption ? `\n\n${esc(item.caption)}` : ""}`;
  return renderPhotoView(env, chatId, sourceMsg, item.photo_file_id, caption, caption, kb([
    [{ text: t(lang, "testimonial_delete_btn"), callback_data: `adm:reviewdel:${item.id}` }],
    [{ text: t(lang, "back"), callback_data: "adm:reviews" }],
  ]));
}

// ---------------- Admin Callback Router ----------------

export async function handleAdminCallback(env, settings, cb, lang, data, answerCb) {
  const from = cb.from;
  const chatId = cb.message.chat.id;
  const sourceMsg = cb.message;

  if (!isAdmin(from.id, env)) {
    await answerCb(t(lang, "admin_only"), true);
    return;
  }

  if (data === "menu:admin") {
    await answerCb();
    return showAdminPanel(env, settings, chatId, lang, sourceMsg);
  }

  if (data === "adm:prices") {
    await clearState(env, from.id);
    await answerCb();
    return showPriceManagement(env, chatId, lang, sourceMsg);
  }
  if (data === "adm:prices:vpn") {
    await clearState(env, from.id);
    await answerCb();
    return showVpnPriceManagement(env, settings, chatId, lang, sourceMsg);
  }
  if (data === "adm:reviews") {
    await clearState(env, from.id);
    await answerCb();
    return showAdminTestimonials(env, chatId, lang, 0, sourceMsg);
  }
  if (data.startsWith("adm:reviews:p:")) {
    await answerCb();
    return showAdminTestimonials(env, chatId, lang, parsePage(data.slice("adm:reviews:p:".length)), sourceMsg);
  }
  if (data === "adm:reviews:add") {
    await setState(env, from.id, "add_testimonial", 0, {});
    await answerCb();
    return renderView(env, chatId, sourceMsg, t(lang, "testimonial_upload_prompt"), kb([
      [{ text: t(lang, "cancel"), callback_data: "adm:reviews" }],
    ]));
  }
  if (data.startsWith("adm:reviewdel:")) {
    const id = parsePositiveId(data.slice("adm:reviewdel:".length));
    const item = id ? await getTestimonial(env, id) : null;
    await answerCb();
    if (!item) return showAdminTestimonials(env, chatId, lang, 0, sourceMsg);
    return renderView(env, chatId, sourceMsg, t(lang, "testimonial_delete_confirm"), kb([
      [{ text: t(lang, "yes_confirm"), callback_data: `adm:reviewdelc:${id}` }],
      [{ text: t(lang, "back"), callback_data: `adm:review:${id}` }],
    ]));
  }
  if (data.startsWith("adm:reviewdelc:")) {
    const id = parsePositiveId(data.slice("adm:reviewdelc:".length));
    const deleted = id ? await deleteTestimonial(env, id) : false;
    await answerCb(t(lang, deleted ? "testimonial_deleted" : "testimonial_not_found"));
    return showAdminTestimonials(env, chatId, lang, 0, sourceMsg);
  }
  if (data.startsWith("adm:review:")) {
    const id = parsePositiveId(data.slice("adm:review:".length));
    await answerCb();
    return id ? showAdminTestimonial(env, chatId, lang, id, sourceMsg) : showAdminTestimonials(env, chatId, lang, 0, sourceMsg);
  }

  if (data.startsWith("adm:pricevpn:")) {
    const key = data.slice("adm:pricevpn:".length);
    const pricing = await loadVpnPricing(env);
    const validKey = key.startsWith("volume_")
      ? Object.hasOwn(pricing.volume, key.slice(7))
      : /^unlimited_[1-3]_[1-3]$/.test(key);
    if (!validKey) {
      await answerCb();
      return showVpnPriceManagement(env, settings, chatId, lang, sourceMsg);
    }
    await setState(env, from.id, "edit_vpn_price", 0, { key });
    await answerCb();
    return renderView(env, chatId, sourceMsg,
      t(lang, "price_vpn_prompt", { label: t(lang, `price_label_${key}`) }),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:prices:vpn" }]]));
  }

  if (data === "adm:stats") {
    await answerCb("🔄");
    return showAdminStats(env, settings, chatId, lang, sourceMsg);
  }

  if (data === "adm:cancel") {
    await clearState(env, from.id);
    await answerCb(t(lang, "cancelled"));
    return showAdminPanel(env, settings, chatId, lang, sourceMsg);
  }

  // ---- VPN Servers & Test Subscription Pool ----
  if (data.startsWith("adm:vpn")) {
    return handleVpnAdminCallback(env, settings, cb, lang, data, answerCb);
  }

  // ---- Products ----
  if (data.startsWith("adm:prods:")) {
    await answerCb();
    const page = parsePage(data.slice("adm:prods:".length));
    return showAdminProducts(env, settings, chatId, lang, page, sourceMsg);
  }

  if (data === "adm:add") {
    await answerCb();
    await setState(env, from.id, "add_product", 0, {});
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "add_product_started"),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data.startsWith("adm:p:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:p:".length));
    if (!id) return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);
    return showAdminProductDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:pcat:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:pcat:".length));
    if (!id) return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);
    return showProductCategoryPicker(env, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:pcats:")) {
    const parts = data.split(":");
    const pid = parsePositiveId(parts[2]);
    const cid = parsePage(parts[3]);
    if (!pid) {
      await answerCb();
      return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);
    }
    const nextCatId = cid > 0 ? cid : null;
    if (nextCatId !== null) {
      const cat = await getCategory(env, nextCatId);
      if (!cat) {
        await answerCb(t(lang, "cat_not_found"), true);
        return showProductCategoryPicker(env, chatId, lang, pid, sourceMsg);
      }
    }
    await updateProductField(env, pid, "category_id", nextCatId);
    await answerCb(t(lang, "product_cat_saved"));
    return showAdminProductDetail(env, settings, chatId, lang, pid, sourceMsg);
  }

  // ---- Categories (Shop Sections) ----
  if (data.startsWith("adm:cats:")) {
    await answerCb();
    return showAdminCategories(env, settings, chatId, lang, parsePage(data.slice("adm:cats:".length)), sourceMsg);
  }

  if (data === "adm:catcnt") {
    await answerCb();
    const active = await countCategories(env, { activeOnly: true });
    await setState(env, from.id, "cat_count", 0, {});
    const presetRows = CAT_COUNT_PRESET_ROWS.map((row) =>
      row.map((n) => ({
        text: n === 0 ? t(lang, "cat_count_single_btn") : t(lang, "cat_count_unit", { n }),
        callback_data: `adm:catcnts:${n}`,
      }))
    );
    presetRows.push([{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]);
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "cat_count_prompt", { active, max: MAX_CATEGORIES }),
      kb(presetRows)
    );
  }

  if (data.startsWith("adm:catcnts:")) {
    const target = parseStrictInt(data.slice("adm:catcnts:".length), { min: 0, max: MAX_CATEGORIES });
    if (target === null) {
      await answerCb(t(lang, "invalid_cat_count", { max: MAX_CATEGORIES }), true);
      return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
    }
    const res = await setCategoryCount(env, target);
    await clearState(env, from.id);
    await answerCb(t(lang, "cat_count_updated", { active: res.activeCount }));
    return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
  }

  if (data === "adm:catadd") {
    await answerCb();
    await setState(env, from.id, "cat_add", 0, {});
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "cat_add_prompt_fa"),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data.startsWith("adm:cat:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:cat:".length));
    if (!id) return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
    return showAdminCategoryDetail(env, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:cate:")) {
    await answerCb();
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    const fCode = parts[3];
    const spec = CATEGORY_FIELD_MAP[fCode];
    if (!id || !spec) return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
    await setState(env, from.id, "cat_edit", 0, { categoryId: id, fieldCode: fCode });
    const promptKey =
      spec.kind === "icon"
        ? "cat_edit_icon_prompt"
        : spec.kind === "sort"
          ? "cat_edit_sort_prompt"
          : "edit_field_prompt_required";
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, promptKey, { label: t(lang, spec.labelKey) }),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data.startsWith("adm:cattog:")) {
    const id = parsePositiveId(data.slice("adm:cattog:".length));
    if (!id) {
      await answerCb();
      return;
    }
    const updated = await toggleCategoryActive(env, id);
    if (!updated) {
      await answerCb(t(lang, "cat_not_found"), true);
      return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
    }
    await answerCb(t(lang, "cat_updated", { id }));
    return showAdminCategoryDetail(env, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:catp:")) {
    await answerCb();
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    if (!id) return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
    return showAdminCategoryProducts(env, settings, chatId, lang, id, parsePage(parts[3]), sourceMsg);
  }

  if (data.startsWith("adm:catdel:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:catdel:".length));
    const c = id ? await getCategory(env, id) : null;
    if (!c) return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "cat_delete_confirm", { id: c.id, name: esc(categoryName(c, lang)) }),
      kb([
        [{ text: t(lang, "yes_confirm"), callback_data: `adm:catdelc:${c.id}` }],
        [{ text: t(lang, "cancel"), callback_data: `adm:cat:${c.id}` }],
      ])
    );
  }

  if (data.startsWith("adm:catdelc:")) {
    const id = parsePositiveId(data.slice("adm:catdelc:".length));
    if (!id) {
      await answerCb();
      return;
    }
    const res = await deleteCategorySafe(env, id);
    if (!res.ok) {
      await answerCb(t(lang, "cat_not_found"), true);
    } else {
      await answerCb(t(lang, "cat_deleted", { id }));
    }
    return showAdminCategories(env, settings, chatId, lang, 0, sourceMsg);
  }

  if (data.startsWith("adm:pe:")) {
    await answerCb();
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    const fCode = parts[3];
    const spec = PRODUCT_FIELD_MAP[fCode];
    if (!id || !spec) return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);

    await setState(env, from.id, "edit_product", 0, { productId: id, fieldCode: fCode });
    const promptKey =
      spec.kind === "min_qty"
        ? "edit_field_prompt_min_qty"
        : spec.kind === "duration"
          ? "edit_field_prompt_duration"
          : spec.kind === "num"
            ? "edit_field_prompt_num"
            : spec.kind === "image"
              ? "edit_field_prompt_img"
              : spec.kind === "required"
                ? "edit_field_prompt_required"
                : "edit_field_prompt_text";
    const promptRows = [];
    if (spec.kind === "duration") {
      for (const presetRow of DURATION_PRESET_ROWS) {
        promptRows.push(
          presetRow.map((d) => ({
            text: t(lang, "duration_days_unit", { days: d }),
            callback_data: `adm:pdset:${id}:${d}`,
          }))
        );
      }
    }
    promptRows.push([{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]);
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, promptKey, { label: t(lang, spec.labelKey) }),
      kb(promptRows)
    );
  }

  if (data.startsWith("adm:pdtog:")) {
    const id = parsePositiveId(data.slice("adm:pdtog:".length));
    if (!id) {
      await answerCb();
      return;
    }
    const updated = await toggleProductDuration(env, id);
    if (!updated) {
      await answerCb(t(lang, "product_not_found"), true);
      return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);
    }
    const on = Number(updated.duration_enabled) === 1;
    const days = Math.max(1, Math.min(30, Number(updated.duration_days) || 30));
    await answerCb(t(lang, on ? "duration_toggled_on" : "duration_toggled_off", { days }));
    return showAdminProductDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:pdset:")) {
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    const days = parseStrictInt(parts[3], { min: 1, max: 30 });
    if (!id || days === null) {
      await answerCb(t(lang, "invalid_duration_days"), true);
      return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);
    }
    await setProductDurationDays(env, id, days);
    await clearState(env, from.id);
    await answerCb(t(lang, "duration_toggled_on", { days }));
    return showAdminProductDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:ptog:")) {
    const id = parsePositiveId(data.slice("adm:ptog:".length));
    if (!id) {
      await answerCb();
      return;
    }
    await toggleProductActive(env, id);
    await answerCb(t(lang, "product_updated", { id }));
    return showAdminProductDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:pdel:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:pdel:".length));
    const p = id ? await getProduct(env, id) : null;
    if (!p) return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "delete_product_confirm", { id: p.id, name: esc(productName(p, lang)) }),
      kb([
        [{ text: t(lang, "yes_confirm"), callback_data: `adm:pdelc:${p.id}` }],
        [{ text: t(lang, "cancel"), callback_data: `adm:p:${p.id}` }],
      ])
    );
  }

  if (data.startsWith("adm:pdelc:")) {
    const id = parsePositiveId(data.slice("adm:pdelc:".length));
    if (!id) {
      await answerCb();
      return;
    }
    const res = await deleteProductSafe(env, id);
    if (!res.ok) {
      if (res.reason === "has_orders") {
        await answerCb(t(lang, "product_has_orders", { count: res.count }), true);
        return showAdminProductDetail(env, settings, chatId, lang, id, sourceMsg);
      }
      await answerCb(t(lang, "product_not_found"), true);
      return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);
    }
    await answerCb(t(lang, "product_deleted", { id }));
    return showAdminProducts(env, settings, chatId, lang, 0, sourceMsg);
  }

  // ---- Orders ----
  if (data.startsWith("adm:ords:")) {
    await answerCb();
    const parts = data.split(":");
    return showAdminOrders(env, settings, chatId, lang, parts[2] || "a", parsePage(parts[3]), sourceMsg);
  }

  if (data.startsWith("adm:orp:")) {
    const id = parsePositiveId(data.slice("adm:orp:".length));
    const order = id ? await getOrder(env, id) : null;
    await answerCb();
    if (!order?.receipt_file_id) {
      return renderView(env, chatId, sourceMsg, t(lang, "order_receipt_unavailable"), kb([[{ text: t(lang, "back"), callback_data: `adm:o:${id || 0}` }]]));
    }
    const receiptText = order.receipt_text
      ? t(lang, "order_receipt_text_admin", { text: esc(truncate(order.receipt_text, 200)) })
      : "";
    const caption = t(lang, "order_receipt_admin", {
      id: order.id,
      customer: userLink(order.user_id, order.first_name, order.username),
      user_id: order.user_id,
      product: esc(productName(order, lang)),
      price: fmtPrice(order.total_price),
      currency: esc(currencyLabel(settings, lang)),
      receipt_text: receiptText,
    });
    const rows = [[{
      text: t(lang, "btn_delete_order_permanent"),
      callback_data: `adm:orderdel:${order.id}:0:0`,
    }]];
    if (order.status === "pending") {
      rows.push([{ text: t(lang, "btn_approve_and_deliver"), callback_data: `adm:opayd:${order.id}` }]);
      rows.push([
        { text: t(lang, "btn_approve_order"), callback_data: `adm:opay:${order.id}` },
        { text: t(lang, "btn_cancel_order"), callback_data: `adm:ocan:${order.id}` },
      ]);
    }
    rows.push([{ text: t(lang, "view_order_btn", { id: order.id }), callback_data: `adm:o:${order.id}` }]);
    return sendPhoto(env, chatId, order.receipt_file_id, caption, kb(rows));
  }

  if (data.startsWith("adm:orderdel:")) {
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    const batchId = parsePage(parts[3]);
    const page = parsePage(parts[4]);
    const order = id ? await getOrder(env, id) : null;
    if (!order) {
      await answerCb(t(lang, "unknown_action"), true);
      return showAdminOrders(env, settings, chatId, lang, "a", 0, sourceMsg);
    }
    await answerCb();
    const cancelCb = Number(order.is_archived) === 1 ? `adm:ao:${id}:${batchId}:${page}` : `adm:o:${id}`;
    return renderView(env, chatId, sourceMsg, t(lang, "delete_order_permanent_confirm", { id }), kb([
      [{ text: t(lang, "yes_delete_order_permanent"), callback_data: `adm:orderdelc:${id}:${batchId}:${page}` }],
      [{ text: t(lang, "cancel"), callback_data: cancelCb }],
    ]));
  }
  if (data.startsWith("adm:orderdelc:")) {
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    const batchId = parsePage(parts[3]);
    const page = parsePage(parts[4]);
    const res = id ? await deleteOrderPermanently(env, id) : { ok: false };
    await answerCb(t(lang, res.ok ? "order_deleted_permanent" : "unknown_action"), !res.ok);
    if (res.isArchived) {
      const batch = res.batchId ? await getArchiveBatch(env, res.batchId) : null;
      return batch
        ? showArchiveBatchDetail(env, settings, chatId, lang, res.batchId, sourceMsg)
        : showArchivedOrders(env, settings, chatId, lang, 0, page, sourceMsg);
    }
    return showAdminOrders(env, settings, chatId, lang, "a", 0, sourceMsg);
  }

  if (data.startsWith("adm:o:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:o:".length));
    if (!id) return showAdminOrders(env, settings, chatId, lang, "a", 0, sourceMsg);
    return showAdminOrderDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:opay:") || data.startsWith("adm:opayd:")) {
    const openDeliver = data.startsWith("adm:opayd:");
    const id = parsePositiveId(data.split(":")[2]);
    if (!id) {
      await answerCb();
      return;
    }
    const res = await approveOrder(env, id);
    if (!res.ok) {
      await answerCb(t(lang, "order_already_processed"), true);
      return showAdminOrderDetail(env, settings, chatId, lang, id, sourceMsg);
    }
    await answerCb(t(lang, "order_approved_toast"));

    // Notify buyer in buyer's language
    const o = res.order;
    const uLang = o.language_code === "en" ? "en" : "fa";
    const uCur = esc(currencyLabel(settings, uLang));
    await notifyUser(
      env,
      o.user_id,
      t(uLang, "order_paid_user_notify", {
        id: o.id,
        product: esc(productName(o, uLang)),
        qty: o.quantity || 1,
        price: fmtPrice(o.total_price),
        currency: uCur,
      }),
      kb([[{ text: t(uLang, "my_orders"), callback_data: "menu:orders" }]])
    );

    // Award referral commission (idempotent)
    const comm = await awardReferralCommission(env, settings, o.id);
    if (comm) await sendReferralCommissionNotification(env, settings, comm);

    if (openDeliver) {
      return startDeliverFlow(env, chatId, from.id, lang, sourceMsg, {
        targetId: o.user_id,
        targetName: o.first_name,
        targetUsername: o.username,
        orderId: o.id,
        productFa: o.name_fa || "",
        productEn: o.name_en || "",
        qty: o.quantity || 1,
        backCb: `adm:o:${o.id}`,
      });
    }
    return showAdminOrderDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:odel:")) {
    const id = parsePositiveId(data.slice("adm:odel:".length));
    const o = id ? await getOrder(env, id) : null;
    if (!o) {
      await answerCb(t(lang, "unknown_action"), true);
      return showAdminOrders(env, settings, chatId, lang, "a", 0, sourceMsg);
    }
    if (o.status !== "paid") {
      await answerCb(t(lang, "order_already_processed"), true);
      return showAdminOrderDetail(env, settings, chatId, lang, id, sourceMsg);
    }
    await answerCb();
    return startDeliverFlow(env, chatId, from.id, lang, sourceMsg, {
      targetId: o.user_id,
      targetName: o.first_name,
      targetUsername: o.username,
      orderId: o.id,
      productFa: o.name_fa || "",
      productEn: o.name_en || "",
      qty: o.quantity || 1,
      backCb: `adm:o:${o.id}`,
    });
  }

  if (data.startsWith("adm:ocan:") || data.startsWith("adm:ocanr:") || data.startsWith("adm:ocann:")) {
    const refundWallet = data.startsWith("adm:ocanr:");
    const id = parsePositiveId(data.split(":")[2]);
    if (!id) {
      await answerCb();
      return;
    }
    const res = await cancelOrder(env, id, { refundWallet });
    if (!res.ok) {
      await answerCb(t(lang, "order_already_processed"), true);
      return showAdminOrderDetail(env, settings, chatId, lang, id, sourceMsg);
    }
    await answerCb(t(lang, "order_cancelled_toast"));

    const o = res.order;
    const uLang = o.language_code === "en" ? "en" : "fa";
    const uCur = esc(currencyLabel(settings, uLang));
    let uText = t(uLang, "order_cancelled_user_notify", {
      id: o.id,
      product: esc(productName(o, uLang)),
      qty: o.quantity || 1,
      price: fmtPrice(o.total_price),
      currency: uCur,
    });
    if (res.refunded) {
      uText += t(uLang, "order_cancelled_refund_note", {
        price: fmtPrice(o.total_price),
        balance: fmtPrice(res.balanceAfter),
        currency: uCur,
      });
    }
    await notifyUser(env, o.user_id, uText, kb([[{ text: t(uLang, "my_orders"), callback_data: "menu:orders" }]]));
    return showAdminOrderDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  // ---- Top-up Requests ----
  if (data.startsWith("adm:tops:")) {
    await answerCb();
    const parts = data.split(":");
    return showAdminTopups(env, settings, chatId, lang, parts[2] || "p", parsePage(parts[3]), sourceMsg);
  }

  if (data.startsWith("adm:t:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:t:".length));
    if (!id) return showAdminTopups(env, settings, chatId, lang, "p", 0, sourceMsg);
    return showAdminTopupDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:topdel:")) {
    const id = parsePositiveId(data.slice("adm:topdel:".length));
    const req = id ? await getTopupRequest(env, id) : null;
    if (!req) {
      await answerCb(t(lang, "unknown_action"), true);
      return showAdminTopups(env, settings, chatId, lang, "p", 0, sourceMsg);
    }
    await answerCb();
    return renderView(env, chatId, sourceMsg, t(lang, "delete_topup_permanent_confirm", { id }), kb([
      [{ text: t(lang, "yes_delete_topup_permanent"), callback_data: `adm:topdelc:${id}` }],
      [{ text: t(lang, "cancel"), callback_data: `adm:t:${id}` }],
    ]));
  }
  if (data.startsWith("adm:topdelc:")) {
    const id = parsePositiveId(data.slice("adm:topdelc:".length));
    const res = id ? await deleteTopupPermanently(env, id) : { ok: false };
    await answerCb(t(lang, res.ok ? "topup_deleted_permanent" : "unknown_action"), !res.ok);
    if (res.isArchived) {
      const batch = res.batchId ? await getArchiveBatch(env, res.batchId) : null;
      return batch
        ? showArchiveBatchDetail(env, settings, chatId, lang, res.batchId, sourceMsg)
        : showArchivedTopups(env, settings, chatId, lang, { batchId: 0, photosOnly: false, page: 0 }, sourceMsg);
    }
    return showAdminTopups(env, settings, chatId, lang, "p", 0, sourceMsg);
  }

  if (data.startsWith("adm:trdel:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:trdel:".length));
    const req = id ? await getTopupRequest(env, id) : null;
    if (!req || (!req.receipt_file_id && !req.receipt_text)) {
      return showAdminTopupDetail(env, settings, chatId, lang, id || 0, sourceMsg);
    }
    return renderView(env, chatId, sourceMsg,
      t(lang, "delete_receipt_confirm", { id }),
      kb([
        [{ text: t(lang, "yes_delete_receipt"), callback_data: `adm:trdelc:${id}` }],
        [{ text: t(lang, "cancel"), callback_data: `adm:t:${id}` }],
      ]));
  }
  if (data.startsWith("adm:trdelc:")) {
    const id = parsePositiveId(data.slice("adm:trdelc:".length));
    const done = id ? await clearTopupReceipt(env, id) : false;
    await answerCb(t(lang, done ? "receipt_deleted" : "unknown_action"), !done);
    return showAdminTopupDetail(env, settings, chatId, lang, id || 0, sourceMsg);
  }

  if (data.startsWith("adm:tapp:") || data.startsWith("adm:tappd:") || data.startsWith("adm:trej:")) {
    const openDeliver = data.startsWith("adm:tappd:");
    const approve = openDeliver || data.startsWith("adm:tapp:");
    const id = parsePositiveId(data.split(":")[2]);
    if (!id) {
      await answerCb();
      return;
    }
    const res = await reviewTopupRequest(env, id, from.id, approve);
    if (!res.ok) {
      await answerCb(t(lang, "topup_already_reviewed"), true);
      return showAdminTopupDetail(env, settings, chatId, lang, id, sourceMsg);
    }
    await answerCb(t(lang, approve ? "topup_approved_toast" : "topup_rejected_toast"));

    const uLang = res.userLang;
    const uCur = esc(currencyLabel(settings, uLang));
    const uMsg = approve
      ? t(uLang, "topup_approved_user", {
          id: res.request.id,
          amount: fmtPrice(res.request.amount),
          balance: fmtPrice(res.balanceAfter),
          currency: uCur,
        })
      : t(uLang, "topup_rejected_user", {
          id: res.request.id,
          amount: fmtPrice(res.request.amount),
          currency: uCur,
          support: esc(supportHandle(settings)),
        });
    await notifyUser(env, res.request.user_id, uMsg, kb([[{ text: t(uLang, "wallet"), callback_data: "menu:wallet" }]]));

    if (openDeliver) {
      const targetUser = await getUser(env, res.request.user_id);
      return startDeliverFlow(env, chatId, from.id, lang, sourceMsg, {
        targetId: res.request.user_id,
        targetName: targetUser?.first_name || "",
        targetUsername: targetUser?.username || "",
        topupId: id,
        backCb: `adm:t:${id}`,
      });
    }
    return showAdminTopupDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:usend:")) {
    const parts = data.split(":");
    const uid = parsePositiveId(parts[2]);
    const src = parts[3] || "u";
    const refId = parsePositiveId(parts[4]);
    const u = uid ? await getUser(env, uid) : null;
    if (!u) {
      await answerCb(t(lang, "search_user_empty"), true);
      return showAdminUsers(env, settings, chatId, lang, 0, sourceMsg);
    }
    await answerCb();
    const backCb = src === "t" && refId ? `adm:t:${refId}` : `adm:u:${u.id}`;
    return startDeliverFlow(env, chatId, from.id, lang, sourceMsg, {
      targetId: u.id,
      targetName: u.first_name || "",
      targetUsername: u.username || "",
      topupId: src === "t" ? refId : null,
      backCb,
    });
  }

  if (data === "adm:deldone") {
    const st = await getState(env, from.id);
    const backCb = st?.state === "admin_deliver" ? st.data?.backCb : "menu:admin";
    const count = st?.state === "admin_deliver" ? st.data?.sentCount || 0 : 0;
    await clearState(env, from.id);
    await answerCb(count > 0 ? t(lang, "deliver_done_toast", { count }) : t(lang, "cancelled"));
    return returnToBackView(env, settings, chatId, lang, backCb, sourceMsg);
  }

  // ---- Archive & Reset ----
  if (data === "adm:arc") {
    await answerCb();
    return showArchiveHub(env, settings, chatId, lang, sourceMsg);
  }

  if (data === "adm:orderwipe") {
    const summary = await getArchiveSummary(env);
    const total = summary.activeOrders + summary.archivedOrders;
    if (!total) {
      await answerCb(t(lang, "archive_delete_orders_nothing"), true);
      return showArchiveHub(env, settings, chatId, lang, sourceMsg);
    }
    await answerCb();
    return renderView(env, chatId, sourceMsg, t(lang, "archive_delete_orders_confirm", {
      active: fmtPrice(summary.activeOrders),
      archived: fmtPrice(summary.archivedOrders),
      total: fmtPrice(total),
    }), kb([
      [{ text: t(lang, "yes_delete_all_orders"), callback_data: `adm:orderwipec:${total}` }],
      [{ text: t(lang, "cancel"), callback_data: "adm:arc" }],
    ]));
  }
  if (data.startsWith("adm:orderwipec:")) {
    const expectedCount = parsePositiveId(data.slice("adm:orderwipec:".length));
    const res = expectedCount ? await deleteAllOrdersPermanently(env, expectedCount) : { ok: false, reason: "invalid" };
    const toastKey = res.ok ? "archive_deleted_orders_toast"
      : res.reason === "changed" ? "archive_delete_orders_changed" : "archive_delete_orders_nothing";
    await answerCb(t(lang, toastKey, { count: fmtPrice(res.deleted || 0) }), !res.ok);
    return showArchiveHub(env, settings, chatId, lang, sourceMsg);
  }

  if (data === "adm:arcdelall") {
    const summary = await getArchiveSummary(env);
    if (!summary.archivedOrders && !summary.archivedTopups) {
      await answerCb(t(lang, "archive_delete_nothing"), true);
      return showArchiveHub(env, settings, chatId, lang, sourceMsg);
    }
    await answerCb();
    return renderView(env, chatId, sourceMsg, t(lang, "archive_delete_all_confirm", {
      orders: fmtPrice(summary.archivedOrders),
      topups: fmtPrice(summary.archivedTopups),
    }), kb([
      [{ text: t(lang, "yes_delete_archived_all"), callback_data: "adm:arcdelallc" }],
      [{ text: t(lang, "cancel"), callback_data: "adm:arc" }],
    ]));
  }
  if (data === "adm:arcdelallc") {
    const res = await deleteAllArchivedRecords(env);
    await answerCb(t(lang, res.ok ? "archive_deleted_all_toast" : "archive_delete_nothing"), !res.ok);
    return showArchiveHub(env, settings, chatId, lang, sourceMsg);
  }
  if (data.startsWith("adm:arcdel:")) {
    const id = parsePositiveId(data.slice("adm:arcdel:".length));
    const batch = id ? await getArchiveBatch(env, id) : null;
    if (!batch) {
      await answerCb(t(lang, "unknown_action"), true);
      return showArchiveBatches(env, settings, chatId, lang, 0, sourceMsg);
    }
    await answerCb();
    return renderView(env, chatId, sourceMsg, t(lang, "archive_delete_batch_confirm", {
      id,
      orders: fmtPrice(batch.orders_count),
      topups: fmtPrice(batch.topups_count),
    }), kb([
      [{ text: t(lang, "yes_delete_archived_batch"), callback_data: `adm:arcdelc:${id}` }],
      [{ text: t(lang, "cancel"), callback_data: `adm:arcbd:${id}` }],
    ]));
  }
  if (data.startsWith("adm:arcdelc:")) {
    const id = parsePositiveId(data.slice("adm:arcdelc:".length));
    const res = id ? await deleteArchivedBatchPermanently(env, id) : { ok: false };
    await answerCb(res.ok
      ? t(lang, "archive_deleted_batch_toast", { id, orders: res.ordersDeleted, topups: res.topupsDeleted })
      : t(lang, "unknown_action"), !res.ok);
    return showArchiveHub(env, settings, chatId, lang, sourceMsg);
  }

  if (data.startsWith("adm:arcr:")) {
    const code = data.slice("adm:arcr:".length);
    const spec = ARCHIVE_SCOPES[code];
    if (!spec) {
      await answerCb();
      return showArchiveHub(env, settings, chatId, lang, sourceMsg);
    }
    const s = await getArchiveSummary(env);
    const hasItems =
      (spec.scope === "orders" && s.activeOrders > 0) ||
      (spec.scope === "topups" && s.activeTopups > 0) ||
      (spec.scope === "both" && (s.activeOrders > 0 || s.activeTopups > 0));
    if (!hasItems) {
      await answerCb(t(lang, "archive_nothing_toast"), true);
      return showArchiveHub(env, settings, chatId, lang, sourceMsg);
    }
    await answerCb();
    return showArchiveConfirm(env, chatId, lang, code, sourceMsg);
  }

  if (data.startsWith("adm:arcrc:")) {
    const code = data.slice("adm:arcrc:".length);
    const spec = ARCHIVE_SCOPES[code];
    if (!spec) {
      await answerCb();
      return showArchiveHub(env, settings, chatId, lang, sourceMsg);
    }
    const res = await archiveRecords(env, { scope: spec.scope, adminId: from.id });
    if (!res.ok) {
      await answerCb(t(lang, "archive_nothing_toast"), true);
      return showArchiveHub(env, settings, chatId, lang, sourceMsg);
    }
    await answerCb(
      t(lang, "archive_done_toast", {
        id: res.batchId,
        orders: res.ordersCount,
        topups: res.topupsCount,
      }),
      true
    );
    return showArchiveHub(env, settings, chatId, lang, sourceMsg);
  }

  if (data.startsWith("adm:arcb:")) {
    await answerCb();
    return showArchiveBatches(env, settings, chatId, lang, parsePage(data.slice("adm:arcb:".length)), sourceMsg);
  }

  if (data.startsWith("adm:arcbd:")) {
    await answerCb();
    const id = parsePositiveId(data.slice("adm:arcbd:".length));
    if (!id) return showArchiveBatches(env, settings, chatId, lang, 0, sourceMsg);
    return showArchiveBatchDetail(env, settings, chatId, lang, id, sourceMsg);
  }

  if (data.startsWith("adm:arcu:")) {
    const id = parsePositiveId(data.slice("adm:arcu:".length));
    if (!id) {
      await answerCb();
      return showArchiveBatches(env, settings, chatId, lang, 0, sourceMsg);
    }
    const res = await restoreArchiveBatch(env, id);
    if (!res.ok) {
      await answerCb(t(lang, "unknown_action"), true);
      return showArchiveBatches(env, settings, chatId, lang, 0, sourceMsg);
    }
    await answerCb(
      t(lang, "archive_restored_toast", { orders: res.ordersRestored, topups: res.topupsRestored }),
      true
    );
    return showArchiveHub(env, settings, chatId, lang, sourceMsg);
  }

  if (data.startsWith("adm:arco:")) {
    await answerCb();
    const parts = data.split(":");
    return showArchivedOrders(env, settings, chatId, lang, parsePage(parts[2]), parsePage(parts[3]), sourceMsg);
  }

  if (data.startsWith("adm:arct:")) {
    await answerCb();
    const parts = data.split(":");
    return showArchivedTopups(
      env,
      settings,
      chatId,
      lang,
      { batchId: parsePage(parts[2]), photosOnly: false, page: parsePage(parts[3]) },
      sourceMsg
    );
  }

  if (data.startsWith("adm:arcp:")) {
    await answerCb();
    return showArchivedTopups(
      env,
      settings,
      chatId,
      lang,
      { batchId: 0, photosOnly: true, page: parsePage(data.slice("adm:arcp:".length)) },
      sourceMsg
    );
  }

  if (data.startsWith("adm:ao:")) {
    await answerCb();
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    const batchId = parsePage(parts[3]);
    const page = parsePage(parts[4]);
    if (!id) return showArchivedOrders(env, settings, chatId, lang, batchId, page, sourceMsg);
    return showArchivedOrderDetail(env, settings, chatId, lang, id, batchId, page, sourceMsg);
  }

  if (data.startsWith("adm:at:")) {
    await answerCb();
    const parts = data.split(":");
    const id = parsePositiveId(parts[2]);
    const srcCode = parts[3] === "p" ? "p" : String(parsePage(parts[3]));
    const page = parsePage(parts[4]);
    if (!id) {
      return showArchivedTopups(
        env,
        settings,
        chatId,
        lang,
        { batchId: srcCode === "p" ? 0 : parsePage(srcCode), photosOnly: srcCode === "p", page },
        sourceMsg
      );
    }
    return showArchivedTopupDetail(env, settings, chatId, lang, id, srcCode, page, sourceMsg);
  }

  // ---- Users & Wallet ----
  if (data.startsWith("adm:usrs:")) {
    await answerCb();
    return showAdminUsers(env, settings, chatId, lang, parsePage(data.slice("adm:usrs:".length)), sourceMsg);
  }

  if (data === "adm:usearch") {
    await answerCb();
    await setState(env, from.id, "user_search", 0, {});
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "search_user_prompt"),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data.startsWith("adm:u:")) {
    await answerCb();
    const uid = parsePositiveId(data.slice("adm:u:".length));
    if (!uid) return showAdminUsers(env, settings, chatId, lang, 0, sourceMsg);
    return showAdminUserDetail(env, settings, chatId, lang, uid, sourceMsg);
  }

  if (data.startsWith("adm:udel:")) {
    await answerCb();
    const uid = parsePositiveId(data.slice("adm:udel:".length));
    const target = uid ? await getUser(env, uid) : null;
    if (!target || isAdmin(uid, env)) return showAdminUsers(env, settings, chatId, lang, 0, sourceMsg);
    return renderView(env, chatId, sourceMsg,
      t(lang, "delete_user_confirm", { id: uid, name: esc(target.first_name || target.username || String(uid)) }),
      kb([
        [{ text: t(lang, "yes_delete_user"), callback_data: `adm:udelc:${uid}` }],
        [{ text: t(lang, "cancel"), callback_data: `adm:u:${uid}` }],
      ]));
  }

  if (data.startsWith("adm:udelc:")) {
    const uid = parsePositiveId(data.slice("adm:udelc:".length));
    if (!uid || isAdmin(uid, env)) {
      await answerCb(t(lang, "unknown_action"), true);
      return showAdminUsers(env, settings, chatId, lang, 0, sourceMsg);
    }
    const result = await deleteUserAndData(env, uid);
    await answerCb(t(lang, result.ok ? "user_deleted" : "search_user_empty"), !result.ok);
    return showAdminUsers(env, settings, chatId, lang, 0, sourceMsg);
  }

  if (data.startsWith("adm:uadd:") || data.startsWith("adm:usub:")) {
    await answerCb();
    const isCredit = data.startsWith("adm:uadd:");
    const uid = parsePositiveId(data.split(":")[2]);
    const u = uid ? await getUser(env, uid) : null;
    if (!u) return showAdminUsers(env, settings, chatId, lang, 0, sourceMsg);
    await setState(env, from.id, "wallet_adjust", 0, { targetId: u.id, dir: isCredit ? "credit" : "debit" });
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, isCredit ? "wallet_adjust_prompt_credit" : "wallet_adjust_prompt_debit", {
        id: u.id,
        balance: fmtPrice(u.wallet_balance || 0),
        currency: esc(currencyLabel(settings, lang)),
      }),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data.startsWith("adm:utx:")) {
    await answerCb();
    const parts = data.split(":");
    const uid = parsePositiveId(parts[2]);
    if (!uid) return showAdminUsers(env, settings, chatId, lang, 0, sourceMsg);
    return showAdminUserTransactions(env, settings, chatId, lang, uid, parsePage(parts[3]), sourceMsg);
  }

  if (data.startsWith("adm:uban:")) {
    const uid = parsePositiveId(data.slice("adm:uban:".length));
    if (!uid) {
      await answerCb();
      return;
    }
    if (isAdmin(uid, env)) {
      await answerCb(t(lang, "cannot_ban_admin"), true);
      return;
    }
    await toggleUserBan(env, uid);
    await answerCb();
    return showAdminUserDetail(env, settings, chatId, lang, uid, sourceMsg);
  }

  // ---- Dynamic Settings ----
  if (data === "adm:set") {
    await answerCb();
    return showSettingsHub(env, chatId, lang, sourceMsg);
  }

  if (data.startsWith("adm:setg:")) {
    await answerCb();
    return showSettingsGroup(env, settings, chatId, lang, data.slice("adm:setg:".length), sourceMsg);
  }

  if (data.startsWith("adm:sett:")) {
    const code = data.slice("adm:sett:".length);
    const def = SETTING_BY_CODE[code];
    if (!def || def.type !== "bool") {
      await answerCb();
      return showSettingsHub(env, chatId, lang, sourceMsg);
    }
    const next = settings[def.key] === "1" ? "0" : "1";
    await setSetting(env, def.key, next);
    settings[def.key] = next;
    await answerCb(`${settingLabel(def, lang)}: ${next === "1" ? "ON" : "OFF"}`);
    return showSettingsGroup(env, settings, chatId, lang, def.group, sourceMsg);
  }

  if (data.startsWith("adm:sete:")) {
    await answerCb();
    const code = data.slice("adm:sete:".length);
    const def = SETTING_BY_CODE[code];
    if (!def) return showSettingsHub(env, chatId, lang, sourceMsg);
    await setState(env, from.id, "edit_setting", 0, { code });
    const current = settings[def.key] ? truncate(settings[def.key], 300) : t(lang, "setting_default_tag");
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "setting_edit_prompt", {
        label: esc(settingLabel(def, lang)),
        current: esc(current),
        hint: esc(settingHint(def, lang)),
      }),
      kb([
        [{ text: t(lang, "reset_default"), callback_data: `adm:setr:${code}` }],
        [{ text: t(lang, "cancel"), callback_data: "adm:cancel" }],
      ])
    );
  }

  if (data.startsWith("adm:setr:")) {
    const code = data.slice("adm:setr:".length);
    const def = SETTING_BY_CODE[code];
    if (!def) {
      await answerCb();
      return showSettingsHub(env, chatId, lang, sourceMsg);
    }
    const defVal = def.defaultVal(env);
    await setSetting(env, def.key, defVal);
    settings[def.key] = defVal;
    await clearState(env, from.id);
    await answerCb(t(lang, "setting_reset_done", { label: settingLabel(def, lang) }));
    return showSettingsGroup(env, settings, chatId, lang, def.group, sourceMsg);
  }

  // ---- Broadcast ----
  if (data === "adm:bc") {
    await answerCb();
    await setState(env, from.id, "broadcast_compose", 0, {});
    return renderView(
      env,
      chatId,
      sourceMsg,
      t(lang, "broadcast_prompt"),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
  }

  if (data === "adm:bcsend" || data === "adm:bcnext") {
    await answerCb();
    return runBroadcastBatch(env, settings, chatId, from.id, lang, sourceMsg);
  }

  await answerCb();
  return showAdminPanel(env, settings, chatId, lang, sourceMsg);
}

// ---------------- Admin Multi-step Message Handler ----------------

export async function handleAdminStateMessage(env, settings, msg, lang) {
  if (await handleVpnAdminStateMessage(env, settings, msg, lang)) return true;
  const from = msg.from;
  const chatId = msg.chat.id;
  const stateRow = await getState(env, from.id);
  if (!stateRow) return false;

  const adminStates = new Set([
    "add_product",
    "edit_product",
    "cat_count",
    "cat_add",
    "cat_edit",
    "edit_setting",
    "edit_vpn_price",
    "add_testimonial",
    "user_search",
    "wallet_adjust",
    "admin_deliver",
    "broadcast_compose",
    "broadcast_ready",
  ]);
  if (!adminStates.has(stateRow.state)) return false;

  const text = (msg.text || "").trim();
  const photoFileId = extractPhotoFileId(msg);

  if (stateRow.state === "edit_vpn_price") {
    if (parseCommand(text)?.cmd === "/cancel") {
      await clearState(env, from.id);
      await showVpnPriceManagement(env, settings, chatId, lang);
      return true;
    }
    const price = parseStrictInt(text, { min: 0, max: 1_000_000_000_000 });
    if (price === null) {
      await sendMessage(env, chatId, t(lang, "invalid_number"));
      return true;
    }
    const key = stateRow.data?.key;
    const saved = await saveVpnPrice(env, key, price);
    if (!saved) {
      await clearState(env, from.id);
      await sendMessage(env, chatId, t(lang, "unknown_action"));
      return true;
    }
    await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, "price_saved", { label: t(lang, `price_label_${key}`) }));
    await showVpnPriceManagement(env, settings, chatId, lang);
    return true;
  }

  if (parseCommand(text)?.cmd === "/cancel") {
    await clearState(env, from.id);
    const counters = await getAdminCounters(env);
    await sendMessage(env, chatId, t(lang, "cancelled"), adminMenuKeyboard(lang, counters));
    return true;
  }

  if (stateRow.state === "add_testimonial") {
    if (!photoFileId) {
      await sendMessage(env, chatId, t(lang, "testimonial_photo_required"), kb([
        [{ text: t(lang, "cancel"), callback_data: "adm:reviews" }],
      ]));
      return true;
    }
    const id = await createTestimonial(env, {
      photoFileId,
      caption: String(msg.caption || "").trim(),
      createdBy: from.id,
    });
    await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, id ? "testimonial_saved" : "testimonial_not_found"), kb([
      [{ text: t(lang, "admin_testimonials_btn"), callback_data: "adm:reviews" }],
      [{ text: t(lang, "back"), callback_data: "menu:admin" }],
    ]));
    return true;
  }

  // ---- Add Product Wizard ----
  if (stateRow.state === "add_product") {
    const step = stateRow.step;
    const data = stateRow.data || {};
    const current = ADD_STEPS[step];
    if (!current) {
      await clearState(env, from.id);
      return true;
    }

    if (current.key === "name_fa") {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      data.name_fa = truncate(text, 200);
    } else if (current.key === "name_en") {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      data.name_en = text === "-" ? data.name_fa : truncate(text, 200);
    } else if (current.key === "description_fa" || current.key === "description_en") {
      data[current.key] = text === "-" ? "" : truncate(text, 2000);
    } else if (current.key === "price") {
      const price = parseStrictInt(text, { min: 0, max: 1_000_000_000_000 });
      if (price === null) {
        await sendMessage(env, chatId, t(lang, "invalid_number"));
        return true;
      }
      data.price = price;
    } else if (current.key === "stock") {
      const stock = parseStrictInt(text, { min: 0, max: 1_000_000_000 });
      if (stock === null) {
        await sendMessage(env, chatId, t(lang, "invalid_number"));
        return true;
      }
      data.stock = stock;
    } else if (current.key === "image_url") {
      if (photoFileId) {
        data.image_url = photoFileId;
      } else if (text === "-") {
        data.image_url = "";
      } else if (isValidImageRef(text)) {
        data.image_url = text;
      } else {
        await sendMessage(env, chatId, t(lang, "invalid_image"));
        return true;
      }
    }

    const next = step + 1;
    if (next >= ADD_STEPS.length) {
      const newId = await createProduct(env, data);
      await clearState(env, from.id);
      const displayName = lang === "en" ? data.name_en || data.name_fa : data.name_fa;
      const catCount = await countCategories(env, { activeOnly: false });
      const doneRows = [];
      if (catCount > 0) {
        doneRows.push([
          { text: t(lang, "edit_product_cat_btn", { name: t(lang, "cat_none_label") }), callback_data: `adm:pcat:${newId}` },
        ]);
      }
      doneRows.push([{ text: t(lang, "admin_products"), callback_data: `adm:p:${newId}` }]);
      doneRows.push([{ text: t(lang, "admin_panel"), callback_data: "menu:admin" }]);
      await sendMessage(
        env,
        chatId,
        t(lang, "product_added", {
          id: newId,
          product: esc(displayName),
          price: fmtPrice(data.price),
          stock: fmtPrice(data.stock),
          currency: esc(currencyLabel(settings, lang)),
        }),
        kb(doneRows)
      );
      return true;
    }

    await setState(env, from.id, "add_product", next, data);
    await sendMessage(
      env,
      chatId,
      t(lang, ADD_STEPS[next].promptKey, { currency: esc(currencyLabel(settings, lang)) }),
      kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
    );
    return true;
  }

  // ---- Edit Product Single Field ----
  if (stateRow.state === "edit_product") {
    const { productId, fieldCode } = stateRow.data || {};
    const spec = PRODUCT_FIELD_MAP[fieldCode];
    if (!productId || !spec) {
      await clearState(env, from.id);
      return true;
    }

    let newVal;
    if (spec.kind === "min_qty") {
      const n = parseStrictInt(text, { min: 1, max: MAX_ORDER_QTY });
      if (n === null) {
        await sendMessage(env, chatId, t(lang, "invalid_min_qty"));
        return true;
      }
      newVal = n;
    } else if (spec.kind === "duration") {
      const days = parseStrictInt(text, { min: 1, max: 30 });
      if (days === null) {
        await sendMessage(env, chatId, t(lang, "invalid_duration_days"));
        return true;
      }
      await setProductDurationDays(env, productId, days);
      await clearState(env, from.id);
      await sendMessage(env, chatId, t(lang, "duration_toggled_on", { days }));
      await showAdminProductDetail(env, settings, chatId, lang, productId, null);
      return true;
    } else if (spec.kind === "num") {
      const n = parseStrictInt(text, { min: 0, max: 1_000_000_000_000 });
      if (n === null) {
        await sendMessage(env, chatId, t(lang, "invalid_number"));
        return true;
      }
      newVal = n;
    } else if (spec.kind === "image") {
      if (photoFileId) newVal = photoFileId;
      else if (text === "-") newVal = "";
      else if (isValidImageRef(text)) newVal = text;
      else {
        await sendMessage(env, chatId, t(lang, "invalid_image"));
        return true;
      }
    } else if (spec.kind === "required") {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      newVal = truncate(text, 200);
    } else {
      newVal = text === "-" ? "" : truncate(text, 2000);
    }

    await updateProductField(env, productId, spec.col, newVal);
    await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, "product_updated", { id: productId }));
    await showAdminProductDetail(env, settings, chatId, lang, productId, null);
    return true;
  }

  // ---- Set Shop Section Count ----
  if (stateRow.state === "cat_count") {
    const target = parseStrictInt(text, { min: 0, max: MAX_CATEGORIES });
    if (target === null) {
      await sendMessage(env, chatId, t(lang, "invalid_cat_count", { max: MAX_CATEGORIES }));
      return true;
    }
    const res = await setCategoryCount(env, target);
    await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, "cat_count_updated", { active: res.activeCount }));
    await showAdminCategories(env, settings, chatId, lang, 0, null);
    return true;
  }

  // ---- Add Shop Section Wizard ----
  if (stateRow.state === "cat_add") {
    const d = stateRow.data || {};
    if (stateRow.step === 0) {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      await setState(env, from.id, "cat_add", 1, { name_fa: truncate(text, 80) });
      await sendMessage(
        env,
        chatId,
        t(lang, "cat_add_prompt_en"),
        kb([[{ text: t(lang, "cancel"), callback_data: "adm:cancel" }]])
      );
      return true;
    }
    if (!text) {
      await sendMessage(env, chatId, t(lang, "invalid_empty"));
      return true;
    }
    const nameEn = text === "-" ? d.name_fa : truncate(text, 80);
    const newId = await createCategory(env, { name_fa: d.name_fa, name_en: nameEn });
    await clearState(env, from.id);
    const displayName = lang === "en" ? nameEn : d.name_fa;
    await sendMessage(env, chatId, t(lang, "cat_added", { id: newId, name: esc(displayName) }));
    await showAdminCategoryDetail(env, chatId, lang, newId, null);
    return true;
  }

  // ---- Edit Shop Section Field ----
  if (stateRow.state === "cat_edit") {
    const { categoryId, fieldCode } = stateRow.data || {};
    const spec = CATEGORY_FIELD_MAP[fieldCode];
    if (!categoryId || !spec) {
      await clearState(env, from.id);
      return true;
    }
    let newVal;
    if (spec.kind === "sort") {
      const n = parseStrictInt(text, { min: 0, max: 9999 });
      if (n === null) {
        await sendMessage(env, chatId, t(lang, "invalid_number"));
        return true;
      }
      newVal = n;
    } else if (spec.kind === "icon") {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      newVal = text === "-" ? "📂" : truncate(text, 8);
    } else {
      if (!text) {
        await sendMessage(env, chatId, t(lang, "invalid_empty"));
        return true;
      }
      newVal = truncate(text, 80);
    }
    await updateCategoryField(env, categoryId, spec.col, newVal);
    await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, "cat_updated", { id: categoryId }));
    await showAdminCategoryDetail(env, chatId, lang, categoryId, null);
    return true;
  }

  // ---- Edit Setting ----
  if (stateRow.state === "edit_setting") {
    const code = stateRow.data?.code;
    const def = SETTING_BY_CODE[code];
    if (!def) {
      await clearState(env, from.id);
      return true;
    }
    const check = validateSettingInput(def, text);
    if (!check.ok) {
      await sendMessage(env, chatId, t(lang, "setting_invalid", { hint: esc(settingHint(def, lang)) }));
      return true;
    }
    await setSetting(env, def.key, check.value);
    settings[def.key] = check.value;
    await clearState(env, from.id);
    await sendMessage(env, chatId, t(lang, "setting_saved", { label: esc(settingLabel(def, lang)) }));
    await showSettingsGroup(env, settings, chatId, lang, def.group, null);
    return true;
  }

  // ---- User Search ----
  if (stateRow.state === "user_search") {
    if (!text) {
      await sendMessage(env, chatId, t(lang, "invalid_empty"));
      return true;
    }
    await clearState(env, from.id);
    const hits = await searchUsers(env, text, 10);
    if (!hits.length) {
      await sendMessage(
        env,
        chatId,
        t(lang, "search_user_empty"),
        kb([
          [{ text: t(lang, "btn_search_user"), callback_data: "adm:usearch" }],
          [{ text: t(lang, "back"), callback_data: "adm:usrs:0" }],
        ])
      );
      return true;
    }
    const rows = hits.map((u) => [
      {
        text: `${u.is_banned ? "🚫" : "👤"} ${truncate(u.first_name || u.username || String(u.id), 20)} (${u.id}) — 💳 ${fmtPrice(u.wallet_balance || 0)}`,
        callback_data: `adm:u:${u.id}`,
      },
    ]);
    rows.push([{ text: t(lang, "back"), callback_data: "adm:usrs:0" }]);
    await sendMessage(env, chatId, t(lang, "search_user_results"), kb(rows));
    return true;
  }

  // ---- Admin Wallet Credit/Debit ----
  if (stateRow.state === "wallet_adjust") {
    const { targetId, dir } = stateRow.data || {};
    const lines = text.split("\n");
    const amt = parseStrictInt(lines[0], { min: 1, max: 1_000_000_000_000 });
    const note = lines.slice(1).join(" ").trim();
    if (amt === null) {
      await sendMessage(env, chatId, t(lang, "invalid_number"));
      return true;
    }

    const isCredit = dir === "credit";
    const res = await adjustWallet(env, targetId, isCredit ? amt : -amt, {
      type: isCredit ? "admin_credit" : "admin_debit",
      refId: from.id,
      note: note || "—",
    });

    if (!res.ok) {
      const target = await getUser(env, targetId);
      await sendMessage(
        env,
        chatId,
        t(lang, "wallet_debit_exceeds", {
          balance: fmtPrice(target?.wallet_balance || 0),
          currency: esc(currencyLabel(settings, lang)),
        })
      );
      return true;
    }

    await clearState(env, from.id);
    const cur = esc(currencyLabel(settings, lang));
    await sendMessage(
      env,
      chatId,
      t(lang, "wallet_adjust_done", { id: targetId, balance: fmtPrice(res.balanceAfter), currency: cur })
    );

    // Notify target user in their own language
    const uCur = esc(currencyLabel(settings, res.lang));
    await notifyUser(
      env,
      targetId,
      t(res.lang, isCredit ? "wallet_adjusted_credit_user" : "wallet_adjusted_debit_user", {
        amount: fmtPrice(amt),
        note: esc(note || "—"),
        balance: fmtPrice(res.balanceAfter),
        currency: uCur,
      }),
      kb([[{ text: t(res.lang, "wallet"), callback_data: "menu:wallet" }]])
    );

    await showAdminUserDetail(env, settings, chatId, lang, targetId, null);
    return true;
  }

  // ---- Manual Product / File Delivery ----
  if (stateRow.state === "admin_deliver") {
    const d = stateRow.data || {};
    const targetId = d.targetId;
    if (!targetId || !msg.message_id) {
      await clearState(env, from.id);
      return true;
    }

    let headerSent = Boolean(d.headerSent);
    if (!headerSent) {
      const targetUser = await getUser(env, targetId);
      const uLang = targetUser?.language_code === "en" ? "en" : "fa";
      const headerText = d.orderId
        ? t(uLang, "deliver_order_user_header", {
            id: d.orderId,
            product: esc(productName({ name_fa: d.productFa, name_en: d.productEn }, uLang)),
          })
        : t(uLang, "deliver_direct_user_header");
      const hRes = await notifyUser(env, targetId, headerText);
      if (hRes.blocked) {
        await clearState(env, from.id);
        await sendMessage(
          env,
          chatId,
          t(lang, "deliver_failed_blocked"),
          kb([[{ text: t(lang, "back"), callback_data: d.backCb || "menu:admin" }]])
        );
        return true;
      }
      if (hRes.ok) headerSent = true;
    }

    const copied = await copyMessageToUser(env, targetId, chatId, msg.message_id);
    if (copied.blocked) {
      await clearState(env, from.id);
      await sendMessage(
        env,
        chatId,
        t(lang, "deliver_failed_blocked"),
        kb([[{ text: t(lang, "back"), callback_data: d.backCb || "menu:admin" }]])
      );
      return true;
    }
    if (!copied.ok) {
      const reason = esc(truncate(copied.res?.description || "error", 120));
      const count = d.sentCount || 0;
      await setState(env, from.id, "admin_deliver", 0, { ...d, headerSent });
      await sendMessage(
        env,
        chatId,
        t(lang, "deliver_failed_other", { reason }),
        kb([
          [
            {
              text: count > 0 ? t(lang, "deliver_done_btn", { count }) : t(lang, "cancel"),
              callback_data: "adm:deldone",
            },
          ],
        ])
      );
      return true;
    }

    const nextCount = (d.sentCount || 0) + 1;
    if (d.orderId) {
      await recordOrderDelivery(env, d.orderId);
    }
    await setState(env, from.id, "admin_deliver", 0, { ...d, headerSent: true, sentCount: nextCount });
    await sendMessage(
      env,
      chatId,
      t(lang, "deliver_item_sent", { count: nextCount }),
      kb([[{ text: t(lang, "deliver_done_btn", { count: nextCount }), callback_data: "adm:deldone" }]])
    );
    return true;
  }

  // ---- Broadcast Compose ----
  if (stateRow.state === "broadcast_compose") {
    const bodyText = (photoFileId ? msg.caption || "" : text).trim();
    if (!photoFileId && !bodyText) {
      await sendMessage(env, chatId, t(lang, "invalid_empty"));
      return true;
    }
    const maxLen = photoFileId ? 950 : 3800;
    const clipped = truncate(bodyText, maxLen);
    const total = await countBroadcastTargets(env, from.id);

    await setState(env, from.id, "broadcast_ready", 0, {
      text: clipped,
      photoFileId: photoFileId || "",
      afterId: 0,
      ok: 0,
      fail: 0,
      blocked: 0,
    });

    const preview = `${photoFileId ? "🖼 [Photo]\n" : ""}${esc(truncate(clipped, 600))}`;
    await sendMessage(
      env,
      chatId,
      t(lang, "broadcast_preview", { total, batch: BROADCAST_BATCH_SIZE, preview }),
      kb([
        [{ text: t(lang, "broadcast_send_btn"), callback_data: "adm:bcsend" }],
        [{ text: t(lang, "cancel"), callback_data: "adm:cancel" }],
      ])
    );
    return true;
  }

  return false;
}
