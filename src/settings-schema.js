// Declarative catalog of all shop settings editable from the Telegram Admin Panel.
// Short `code` values keep Telegram inline callback_data well under the 64-byte limit.

import { normalizeUsername, parsePresets, parseStrictInt } from "./utils.js";

export const SETTING_GROUPS = [
  { id: "gen", labelKey: "setg_gen" },
  { id: "txt", labelKey: "setg_txt" },
  { id: "pay", labelKey: "setg_pay" },
  { id: "ref", labelKey: "setg_ref" },
  { id: "sys", labelKey: "setg_sys" },
];

export const SETTINGS_DEF = [
  // ---- General ----
  {
    code: "snf",
    key: "shop_name_fa",
    group: "gen",
    type: "text",
    required: true,
    label_fa: "نام فروشگاه (فارسی)",
    label_en: "Shop Name (FA)",
    hint_fa: "مثال: فروشگاه من 🛍️",
    hint_en: "Example: فروشگاه من 🛍️",
    defaultVal: (env) => env.SHOP_NAME_FA || "فروشگاه من 🛍️",
  },
  {
    code: "sne",
    key: "shop_name_en",
    group: "gen",
    type: "text",
    required: true,
    label_fa: "نام فروشگاه (انگلیسی)",
    label_en: "Shop Name (EN)",
    hint_fa: "مثال: My Shop 🛍️",
    hint_en: "Example: My Shop 🛍️",
    defaultVal: (env) => env.SHOP_NAME_EN || "My Shop 🛍️",
  },
  {
    code: "cf",
    key: "currency_fa",
    group: "gen",
    type: "text",
    required: true,
    label_fa: "واحد پول (فارسی)",
    label_en: "Currency Label (FA)",
    hint_fa: "مثال: تومان، ریال، دلار، تتر",
    hint_en: "Example: تومان, ریال, USDT",
    defaultVal: () => "تومان",
  },
  {
    code: "ce",
    key: "currency_en",
    group: "gen",
    type: "text",
    required: true,
    label_fa: "واحد پول (انگلیسی)",
    label_en: "Currency Label (EN)",
    hint_fa: "مثال: Toman, USD, USDT",
    hint_en: "Example: Toman, USD, USDT",
    defaultVal: () => "Toman",
  },
  {
    code: "su",
    key: "support_username",
    group: "gen",
    type: "username",
    label_fa: "یوزرنیم پشتیبانی",
    label_en: "Support Username",
    hint_fa: "بدون @ یا با @ وارد کنید (برای حذف «-» بفرستید).",
    hint_en: "Enter username with or without @ (send '-' to clear).",
    defaultVal: (env) => normalizeUsername(env.SUPPORT_USERNAME || ""),
  },
  {
    code: "bu",
    key: "bot_username",
    group: "gen",
    type: "username",
    label_fa: "یوزرنیم ربات (لینک دعوت)",
    label_en: "Bot Username (invite link)",
    hint_fa: "به‌طور خودکار از تلگرام خوانده می‌شود؛ در صورت نیاز دستی تغییر دهید.",
    hint_en: "Auto-detected via Telegram getMe; override here if needed.",
    defaultVal: (env) => normalizeUsername(env.BOT_USERNAME || ""),
  },

  // ---- Texts ----
  {
    code: "wf",
    key: "welcome_fa",
    group: "txt",
    type: "text",
    label_fa: "متن خوش‌آمدگویی (FA)",
    label_en: "Welcome Text (FA)",
    hint_fa: "متغیرهای مجاز: {name} و {shop}. برای بازگشت به پیش‌فرض «-» بفرستید.",
    hint_en: "Placeholders: {name}, {shop}. Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "we",
    key: "welcome_en",
    group: "txt",
    type: "text",
    label_fa: "متن خوش‌آمدگویی (EN)",
    label_en: "Welcome Text (EN)",
    hint_fa: "متغیرهای مجاز: {name} و {shop}. برای پیش‌فرض «-» بفرستید.",
    hint_en: "Placeholders: {name}, {shop}. Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "af",
    key: "about_fa",
    group: "txt",
    type: "text",
    label_fa: "متن درباره ما (FA)",
    label_en: "About Us Text (FA)",
    hint_fa: "متغیرهای مجاز: {shop} و {support}. برای پیش‌فرض «-» بفرستید.",
    hint_en: "Placeholders: {shop}, {support}. Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "ae",
    key: "about_en",
    group: "txt",
    type: "text",
    label_fa: "متن درباره ما (EN)",
    label_en: "About Us Text (EN)",
    hint_fa: "متغیرهای مجاز: {shop} و {support}. برای پیش‌فرض «-» بفرستید.",
    hint_en: "Placeholders: {shop}, {support}. Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "hf",
    key: "help_fa",
    group: "txt",
    type: "text",
    label_fa: "متن راهنما (FA)",
    label_en: "Help Text (FA)",
    hint_fa: "متن دلخواه راهنما. برای پیش‌فرض «-» بفرستید.",
    hint_en: "Custom help text. Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "he",
    key: "help_en",
    group: "txt",
    type: "text",
    label_fa: "متن راهنما (EN)",
    label_en: "Help Text (EN)",
    hint_fa: "متن دلخواه راهنما (انگلیسی). برای پیش‌فرض «-» بفرستید.",
    hint_en: "Custom help text (EN). Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "sf",
    key: "support_fa",
    group: "txt",
    type: "text",
    label_fa: "متن پشتیبانی (FA)",
    label_en: "Support Text (FA)",
    hint_fa: "متغیر مجاز: {support}. برای پیش‌فرض «-» بفرستید.",
    hint_en: "Placeholder: {support}. Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "se",
    key: "support_en",
    group: "txt",
    type: "text",
    label_fa: "متن پشتیبانی (EN)",
    label_en: "Support Text (EN)",
    hint_fa: "متغیر مجاز: {support}. برای پیش‌فرض «-» بفرستید.",
    hint_en: "Placeholder: {support}. Send '-' for default.",
    defaultVal: () => "",
  },

  // ---- Payment & Wallet ----
  {
    code: "wle",
    key: "wallet_enabled",
    group: "pay",
    type: "bool",
    label_fa: "سیستم کیف پول",
    label_en: "Wallet System",
    defaultVal: () => "1",
  },
  {
    code: "moe",
    key: "manual_order_enabled",
    group: "pay",
    type: "bool",
    label_fa: "سفارش دستی (هماهنگی با ادمین)",
    label_en: "Manual Order Payment",
    defaultVal: () => "1",
  },
  {
    code: "pc",
    key: "payment_card",
    group: "pay",
    type: "text",
    label_fa: "شماره کارت / آدرس ولت",
    label_en: "Payment Card / Wallet",
    hint_fa: "شماره کارت بانکی یا آدرس کیف پول برای شارژ کاربران (برای حذف «-»).",
    hint_en: "Bank card number or crypto wallet shown on top-up (send '-' to clear).",
    defaultVal: () => "",
  },
  {
    code: "pch",
    key: "payment_card_holder",
    group: "pay",
    type: "text",
    label_fa: "نام صاحب کارت / حساب",
    label_en: "Account Holder Name",
    hint_fa: "نام و نام خانوادگی صاحب حساب (برای حذف «-»).",
    hint_en: "Name of the bank account holder (send '-' to clear).",
    defaultVal: () => "",
  },
  {
    code: "mt",
    key: "min_topup",
    group: "pay",
    type: "int",
    min: 1,
    max: 1_000_000_000,
    label_fa: "حداقل مبلغ شارژ",
    label_en: "Minimum Top-Up Amount",
    hint_fa: "یک عدد صحیح بزرگ‌تر از صفر وارد کنید.",
    hint_en: "Enter a positive integer.",
    defaultVal: () => "10000",
  },
  {
    code: "tp",
    key: "topup_presets",
    group: "pay",
    type: "presets",
    label_fa: "مبالغ پیشنهادی شارژ",
    label_en: "Top-Up Preset Amounts",
    hint_fa: "اعداد را با ویرگول جدا کنید (حداکثر ۸ عدد). مثال: 50000,100000,250000,500000",
    hint_en: "Comma-separated positive integers (max 8). Example: 50000,100000,250000,500000",
    defaultVal: () => "50000,100000,250000,500000",
  },
  {
    code: "tif",
    key: "topup_info_fa",
    group: "pay",
    type: "text",
    label_fa: "توضیحات شارژ (FA)",
    label_en: "Top-Up Instructions (FA)",
    hint_fa: "متن راهنمای واریز فارسی. برای پیش‌فرض «-» بفرستید.",
    hint_en: "Custom top-up note (FA). Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "tie",
    key: "topup_info_en",
    group: "pay",
    type: "text",
    label_fa: "توضیحات شارژ (EN)",
    label_en: "Top-Up Instructions (EN)",
    hint_fa: "متن راهنمای واریز انگلیسی. برای پیش‌فرض «-» بفرستید.",
    hint_en: "Custom top-up note (EN). Send '-' for default.",
    defaultVal: () => "",
  },

  // ---- Referral ----
  {
    code: "rfe",
    key: "referral_enabled",
    group: "ref",
    type: "bool",
    label_fa: "سیستم زیرمجموعه‌گیری",
    label_en: "Referral System",
    defaultVal: () => "1",
  },
  {
    code: "rb",
    key: "referral_bonus",
    group: "ref",
    type: "int",
    min: 0,
    max: 1_000_000_000,
    label_fa: "پاداش عضویت زیرمجموعه",
    label_en: "Referral Signup Bonus",
    hint_fa: "مبلغی که با عضویت هر زیرمجموعه به کیف پول معرف واریز می‌شود (0 = غیرفعال).",
    hint_en: "Wallet bonus credited when a referred user joins (0 = disabled).",
    defaultVal: () => "5000",
  },
  {
    code: "rc",
    key: "referral_commission_percent",
    group: "ref",
    type: "int",
    min: 0,
    max: 100,
    label_fa: "درصد پورسانت خرید زیرمجموعه",
    label_en: "Referral Purchase Commission (%)",
    hint_fa: "عدد بین 0 تا 100 (0 = غیرفعال).",
    hint_en: "Integer between 0 and 100 (0 = disabled).",
    defaultVal: () => "5",
  },
  {
    code: "rtf",
    key: "referral_text_fa",
    group: "ref",
    type: "text",
    label_fa: "متن صفحه دعوت (FA)",
    label_en: "Referral Intro Text (FA)",
    hint_fa: "متغیرهای مجاز: {shop}، {bonus}، {percent}، {currency}. برای پیش‌فرض «-».",
    hint_en: "Placeholders: {shop}, {bonus}, {percent}, {currency}. Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "rte",
    key: "referral_text_en",
    group: "ref",
    type: "text",
    label_fa: "متن صفحه دعوت (EN)",
    label_en: "Referral Intro Text (EN)",
    hint_fa: "متغیرهای مجاز: {shop}، {bonus}، {percent}، {currency}. برای پیش‌فرض «-».",
    hint_en: "Placeholders: {shop}, {bonus}, {percent}, {currency}. Send '-' for default.",
    defaultVal: () => "",
  },

  // ---- System ----
  {
    code: "ps",
    key: "page_size",
    group: "sys",
    type: "int",
    min: 1,
    max: 15,
    label_fa: "تعداد آیتم در هر صفحه",
    label_en: "Items Per Page",
    hint_fa: "عدد بین 1 تا 15 (پیش‌فرض: 5).",
    hint_en: "Integer between 1 and 15 (default: 5).",
    defaultVal: () => "5",
  },
  {
    code: "vpe",
    key: "vpn_enabled",
    group: "sys",
    type: "bool",
    label_fa: "نمایش بخش VPN",
    label_en: "Enable VPN Section",
    defaultVal: () => "1",
  },
  {
    code: "vte",
    key: "vpn_test_enabled",
    group: "sys",
    type: "bool",
    label_fa: "دریافت سرور تست رایگان",
    label_en: "Enable Free Test Server",
    defaultVal: () => "1",
  },
  {
    code: "vtf",
    key: "vpn_test_info_fa",
    group: "txt",
    type: "text",
    label_fa: "متن راهنمای سرور تست (FA)",
    label_en: "Test Server Note (FA)",
    hint_fa: "زیر لینک سرور تست نمایش داده می‌شود. برای خالی گذاشتن «-» بفرستید.",
    hint_en: "Shown below the delivered test link. Send '-' to clear.",
    defaultVal: () => "",
  },
  {
    code: "vtn",
    key: "vpn_test_info_en",
    group: "txt",
    type: "text",
    label_fa: "متن راهنمای سرور تست (EN)",
    label_en: "Test Server Note (EN)",
    hint_fa: "زیر لینک سرور تست (انگلیسی). برای خالی گذاشتن «-» بفرستید.",
    hint_en: "Shown below the delivered test link (English). Send '-' to clear.",
    defaultVal: () => "",
  },
  {
    code: "mm",
    key: "maintenance_mode",
    group: "sys",
    type: "bool",
    label_fa: "حالت تعمیر (بستن موقت)",
    label_en: "Maintenance Mode",
    defaultVal: () => "0",
  },
  {
    code: "mf",
    key: "maintenance_fa",
    group: "sys",
    type: "text",
    label_fa: "پیام حالت تعمیر (FA)",
    label_en: "Maintenance Message (FA)",
    hint_fa: "برای پیش‌فرض «-» بفرستید.",
    hint_en: "Send '-' for default.",
    defaultVal: () => "",
  },
  {
    code: "me",
    key: "maintenance_en",
    group: "sys",
    type: "text",
    label_fa: "پیام حالت تعمیر (EN)",
    label_en: "Maintenance Message (EN)",
    hint_fa: "برای پیش‌فرض «-» بفرستید.",
    hint_en: "Send '-' for default.",
    defaultVal: () => "",
  },
];

export const SETTING_BY_CODE = Object.fromEntries(SETTINGS_DEF.map((d) => [d.code, d]));
export const SETTING_BY_KEY = Object.fromEntries(SETTINGS_DEF.map((d) => [d.key, d]));

export function settingLabel(def, lang) {
  return lang === "en" ? def.label_en : def.label_fa;
}

export function settingHint(def, lang) {
  return lang === "en" ? def.hint_en || "" : def.hint_fa || "";
}

export function validateSettingInput(def, rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (def.type === "text") {
    if (trimmed === "-") {
      if (def.required) return { ok: false };
      return { ok: true, value: "" };
    }
    if (!trimmed && def.required) return { ok: false };
    if (trimmed.length > 2000) return { ok: false };
    return { ok: true, value: trimmed };
  }
  if (def.type === "username") {
    if (trimmed === "-") return { ok: true, value: "" };
    const clean = normalizeUsername(trimmed);
    if (!clean || clean.length < 3 || clean.length > 64) return { ok: false };
    return { ok: true, value: clean };
  }
  if (def.type === "int") {
    const n = parseStrictInt(trimmed, { min: def.min ?? 0, max: def.max ?? Number.MAX_SAFE_INTEGER });
    if (n === null) return { ok: false };
    return { ok: true, value: String(n) };
  }
  if (def.type === "presets") {
    const list = parsePresets(trimmed);
    if (!list.length) return { ok: false };
    return { ok: true, value: list.join(",") };
  }
  if (def.type === "bool") {
    if (trimmed === "1" || trimmed === "0") return { ok: true, value: trimmed };
    return { ok: false };
  }
  return { ok: false };
}

export function buildDefaultSettings(env) {
  const out = {};
  for (const def of SETTINGS_DEF) {
    out[def.key] = def.defaultVal(env || {});
  }
  return out;
}

export function shopName(settings, lang) {
  return lang === "en" ? settings.shop_name_en : settings.shop_name_fa;
}

export function currencyLabel(settings, lang) {
  return lang === "en" ? settings.currency_en : settings.currency_fa;
}

export function supportHandle(settings) {
  const u = normalizeUsername(settings.support_username);
  return u ? `@${u}` : "—";
}

export function getPageSize(settings) {
  const n = parseStrictInt(settings.page_size, { min: 1, max: 15 });
  return n ?? 5;
}
