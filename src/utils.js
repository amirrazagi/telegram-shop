// Pure utility helpers (zero external dependencies)

const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";

export function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function fmtPrice(n) {
  const num = Number(n) || 0;
  return num.toLocaleString("en-US");
}

export function toAsciiDigits(input) {
  return String(input ?? "")
    .replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)));
}

/**
 * Strictly parse a non-negative integer from user text (supports Persian/Arabic digits
 * and thousands separators `,` / `٬` / `_` / spaces). Rejects trailing garbage like "120abc".
 */
export function parseStrictInt(input, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const cleaned = toAsciiDigits(input).trim().replace(/[,٬_\s]/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isSafeInteger(num) || num < min || num > max) return null;
  return num;
}

/**
 * Strictly parse a positive integer ID (e.g. from callback_data).
 */
export function parsePositiveId(input) {
  const s = String(input ?? "").trim();
  if (!/^\d+$/.test(s)) return null;
  const num = Number(s);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

export function parsePage(input) {
  const s = String(input ?? "").trim();
  if (!/^\d+$/.test(s)) return 0;
  const num = Number(s);
  return Number.isSafeInteger(num) && num >= 0 ? num : 0;
}

/**
 * Constant-time string equality check (safe for Workers & Node without node:crypto).
 */
export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  const maxLen = Math.max(bufA.length, bufB.length);
  let diff = bufA.length ^ bufB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Short random hex nonce for order confirmation idempotency (fits well under 64-byte callback_data limit).
 */
export function randomNonce(bytes = 4) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function normalizeUsername(u) {
  return String(u ?? "").trim().replace(/^@+/, "").replace(/[^A-Za-z0-9_]/g, "");
}

/**
 * Validate product image reference: accepts either an `https://` URL or a Telegram `file_id`.
 */
export function isValidImageRef(val) {
  const s = String(val ?? "").trim();
  if (!s) return false;
  if (s.startsWith("https://")) {
    try {
      const u = new URL(s);
      return u.protocol === "https:" && Boolean(u.hostname);
    } catch {
      return false;
    }
  }
  if (s.includes("://") || s.includes(" ") || s.startsWith("javascript:")) return false;
  // Telegram photo file_ids are base64url-like tokens (>= 20 chars)
  return /^[A-Za-z0-9_-]{20,256}$/.test(s);
}

/**
 * Pick the highest-resolution photo file_id from a Telegram Message.
 */
export function extractPhotoFileId(msg) {
  if (!Array.isArray(msg?.photo) || msg.photo.length === 0) return null;
  const best = msg.photo[msg.photo.length - 1];
  return best?.file_id || null;
}

export function getAdminIds(env) {
  const raw = [env.ADMIN_ID, env.ADMIN_IDS]
    .filter((v) => v !== undefined && v !== null && v !== "")
    .map((v) => String(v))
    .join(",")
    .split(/[\s,;]+/)
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter((s) => /^\d+$/.test(s));
  return [...new Set(raw)];
}

export function isAdmin(userId, env) {
  if (userId === null || userId === undefined) return false;
  return getAdminIds(env).includes(String(userId));
}

/**
 * Parse bot commands like `/start`, `/start ref_123`, `/start@MyBot ref_123`.
 */
export function parseCommand(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const spaceIdx = trimmed.indexOf(" ");
  const head = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
  const cmd = head.split("@")[0].toLowerCase();
  return { cmd, arg };
}

export function truncate(str, maxLen) {
  const s = String(str ?? "");
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)) + "…";
}

export function formatShortDate(iso) {
  if (!iso) return "—";
  return String(iso).replace("T", " ").slice(0, 16);
}

export function parsePresets(str) {
  const nums = String(str ?? "")
    .split(/[,،\s]+/)
    .map((part) => parseStrictInt(part, { min: 1 }))
    .filter((n) => n !== null);
  return [...new Set(nums)].slice(0, 8);
}

/**
 * Render a user/admin-supplied plain text template with `{var}` substitution,
 * safely HTML-escaping BOTH template text and variable values so broken HTML can never crash Telegram.
 */
export function renderSafeTemplate(template, vars = {}) {
  let out = esc(template);
  for (const [k, v] of Object.entries(vars)) {
    out = out.replaceAll(`{${k}}`, esc(v ?? ""));
  }
  return out;
}

export function userLink(userId, name, username) {
  const cleanName = String(name ?? "").trim();
  const uname = normalizeUsername(username);
  const label = esc(cleanName || (uname ? `@${uname}` : `#${userId}`));
  const suffix = uname ? ` (@${esc(uname)})` : "";
  return `<a href="tg://user?id=${esc(userId)}">${label}</a>${suffix}`;
}

/**
 * Returns YYYY-MM-DD in Iran Standard Time (UTC+03:30) for daily per-server VPN test limits.
 */
export function iranDateKey(nowMs = Date.now()) {
  return new Date(nowMs + 210 * 60 * 1000).toISOString().slice(0, 10);
}
