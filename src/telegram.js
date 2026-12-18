// Telegram Bot API wrapper with safe photo<->text message transitions

import { markUserBlocked, setSetting } from "./db.js";
import { normalizeUsername } from "./utils.js";

export function isBlockedTelegramError(resData) {
  if (!resData || resData.ok) return false;
  const code = resData.error_code;
  const desc = String(resData.description || "").toLowerCase();
  return (
    code === 403 ||
    desc.includes("bot was blocked by the user") ||
    desc.includes("user is deactivated") ||
    desc.includes("chat not found")
  );
}

export function isNotModifiedError(resData) {
  const desc = String(resData?.description || "").toLowerCase();
  return resData?.error_code === 400 && desc.includes("message is not modified");
}

export function isHtmlParseError(resData) {
  const desc = String(resData?.description || "").toLowerCase();
  return resData?.error_code === 400 && desc.includes("can't parse entities");
}

export function stripHtmlTags(html) {
  return String(html ?? "")
    .replace(/<[^>]+>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

export function isMediaMessage(msg) {
  return Boolean(msg && (msg.photo || msg.video || msg.document || msg.animation || msg.audio));
}

export async function tg(env, method, payload = {}) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is not set");
  let res;
  try {
    const multipart = typeof FormData !== "undefined" && payload instanceof FormData;
    res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      ...(multipart ? {} : { headers: { "content-type": "application/json" } }),
      body: multipart ? payload : JSON.stringify(payload),
    });
  } catch (e) {
    console.error("Telegram fetch error", method, e);
    return { ok: false, error_code: 0, description: String(e?.message || e) };
  }

  const data = await res.json().catch(() => ({ ok: false, error_code: res.status }));
  if (!res.ok || data.ok === false) {
    if (!isNotModifiedError(data)) {
      console.error("Telegram API error", method, res.status, JSON.stringify(data));
    }
  }
  return data;
}

export async function setMiniAppMenuButton(env, chatId, url, text) {
  let appUrl;
  try {
    appUrl = new URL(String(url || ""));
  } catch {
    return { ok: false, description: "Invalid Mini App URL" };
  }
  if (appUrl.protocol !== "https:" || !Number.isSafeInteger(Number(chatId)) || !env?.BOT_TOKEN) {
    return { ok: false, description: "Mini App menu button is not configured" };
  }
  return tg(env, "setChatMenuButton", {
    chat_id: Number(chatId),
    menu_button: {
      type: "web_app",
      text: String(text || "Open store").slice(0, 64),
      web_app: { url: appUrl.toString() },
    },
  });
}

export async function sendMessage(env, chatId, text, extra = {}) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  };
  const res = await tg(env, "sendMessage", payload);
  if (isHtmlParseError(res)) {
    const { parse_mode: _pm, ...plain } = payload;
    return tg(env, "sendMessage", { ...plain, text: stripHtmlTags(text) });
  }
  return res;
}

function photoPayload(chatId, photo, caption, extra = {}) {
  return { chat_id: chatId, photo, caption, parse_mode: "HTML", ...extra };
}

function multipartPhotoPayload(payload) {
  const form = new FormData();
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined || value === null) continue;
    if (key === "photo") {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      form.append(key, new Blob([bytes], { type: "image/jpeg" }), "mrc-welcome.jpg");
    } else if (typeof value === "object") {
      form.append(key, JSON.stringify(value));
    } else {
      form.append(key, String(value));
    }
  }
  return form;
}

export async function sendPhoto(env, chatId, photo, caption, extra = {}) {
  const payload = photoPayload(chatId, photo, caption, extra);
  const binaryPhoto = photo instanceof Uint8Array || photo instanceof ArrayBuffer;
  const requestPayload = binaryPhoto ? multipartPhotoPayload(payload) : payload;
  const res = await tg(env, "sendPhoto", requestPayload);
  if (isHtmlParseError(res)) {
    const plainPayload = { ...payload, caption: stripHtmlTags(caption).slice(0, 1024) };
    return tg(env, "sendPhoto", binaryPhoto ? multipartPhotoPayload(plainPayload) : plainPayload);
  }
  return res;
}

export async function editMessage(env, chatId, messageId, text, extra = {}) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  };
  const res = await tg(env, "editMessageText", payload);
  if (isHtmlParseError(res)) {
    const { parse_mode: _pm, ...plain } = payload;
    return tg(env, "editMessageText", { ...plain, text: stripHtmlTags(text) });
  }
  return res;
}

export function deleteMessage(env, chatId, messageId) {
  return tg(env, "deleteMessage", {
    chat_id: chatId,
    message_id: messageId,
  });
}

/**
 * Smart text view renderer:
 * - If no `sourceMsg` -> sendMessage
 * - If `sourceMsg` is a photo/media message -> sendMessage FIRST, then delete old media message
 *   (fixes Telegram 400 "there is no text in the message to edit" bug and never leaves user with empty chat!)
 * - If `sourceMsg` is a text message -> editMessageText; if it fails (not "not modified"), fallback to sendMessage
 */
export async function renderView(env, chatId, sourceMsg, text, extra = {}) {
  // date === 0 indicates Telegram Bot API InaccessibleMessage (>48h old or deleted)
  if (!sourceMsg?.message_id || sourceMsg.date === 0) {
    return sendMessage(env, chatId, text, extra);
  }
  if (isMediaMessage(sourceMsg)) {
    const sent = await sendMessage(env, chatId, text, extra);
    if (sent?.ok) {
      await deleteMessage(env, chatId, sourceMsg.message_id);
    }
    return sent;
  }
  const edited = await editMessage(env, chatId, sourceMsg.message_id, text, extra);
  if (edited?.ok || isNotModifiedError(edited)) {
    return edited;
  }
  // Message may be too old (>48h) or deleted; send a fresh one
  return sendMessage(env, chatId, text, extra);
}

/**
 * Smart photo view renderer:
 * - Sends the photo FIRST so a broken image URL never deletes the user's previous menu!
 * - Only deletes `sourceMsg` after `sendPhoto` succeeds.
 * - Falls back gracefully to text `renderView` if `sendPhoto` fails.
 */
export async function renderPhotoView(env, chatId, sourceMsg, photo, caption, fallbackText, extra = {}) {
  if (!photo) {
    return renderView(env, chatId, sourceMsg, fallbackText || caption, extra);
  }
  const sent = await sendPhoto(env, chatId, photo, caption, extra);
  if (sent?.ok) {
    if (sourceMsg?.message_id) {
      await deleteMessage(env, chatId, sourceMsg.message_id);
    }
    return sent;
  }
  // Photo failed (broken URL / unreachable / caption issue) -> gracefully render text view
  return renderView(env, chatId, sourceMsg, fallbackText || caption, extra);
}

/**
 * Safe notification sender that automatically marks `is_blocked = 1` on Telegram 403/chat-not-found.
 */
export async function notifyUser(env, userId, text, extra = {}) {
  const res = await sendMessage(env, userId, text, extra);
  if (isBlockedTelegramError(res)) {
    await markUserBlocked(env, userId);
    return { ok: false, blocked: true, res };
  }
  return { ok: Boolean(res?.ok), blocked: false, res };
}

export async function notifyUserPhoto(env, userId, photo, caption, extra = {}) {
  const res = await sendPhoto(env, userId, photo, caption, extra);
  if (isBlockedTelegramError(res)) {
    await markUserBlocked(env, userId);
    return { ok: false, blocked: true, res };
  }
  return { ok: Boolean(res?.ok), blocked: false, res };
}

/**
 * Copies any message (text, document/file, photo, video, audio, voice, animation, etc.)
 * to a user without showing the "Forwarded from" header, tracking blocked users.
 */
export async function copyMessageToUser(env, toUserId, fromChatId, messageId, extra = {}) {
  const res = await tg(env, "copyMessage", {
    chat_id: toUserId,
    from_chat_id: fromChatId,
    message_id: messageId,
    ...extra,
  });
  if (isBlockedTelegramError(res)) {
    await markUserBlocked(env, toUserId);
    return { ok: false, blocked: true, res };
  }
  return { ok: Boolean(res?.ok), blocked: false, res };
}

/**
 * Ensures answerCallbackQuery is called AT MOST ONCE per callback_query (fixes duplicate answer bug).
 */
export function createCallbackAnswerer(env, callbackQueryId) {
  let answered = false;
  return async (text = "", showAlert = false) => {
    if (answered || !callbackQueryId) return;
    answered = true;
    const payload = { callback_query_id: callbackQueryId };
    if (text) payload.text = text.slice(0, 200);
    if (showAlert) payload.show_alert = true;
    await tg(env, "answerCallbackQuery", payload);
  };
}

/**
 * Resolve bot username for referral links:
 * 1) DB setting `bot_username` (editable from admin panel)
 * 2) `env.BOT_USERNAME`
 * 3) Auto-fetch via Telegram `getMe` and cache in D1 `settings`
 */
export async function getBotUsername(env, settings) {
  const fromSetting = normalizeUsername(settings?.bot_username);
  if (fromSetting) return fromSetting;
  const fromEnv = normalizeUsername(env.BOT_USERNAME);
  if (fromEnv) return fromEnv;
  if (!env.BOT_TOKEN) return "";
  const me = await tg(env, "getMe", {});
  const uname = normalizeUsername(me?.result?.username);
  if (uname) {
    if (settings) settings.bot_username = uname;
    await setSetting(env, "bot_username", uname);
  }
  return uname;
}
