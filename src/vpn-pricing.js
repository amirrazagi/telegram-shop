// Fixed VPN retail prices in Toman. Admins can adjust unlimited-plan tariffs in the price panel.
export const UNLIMITED_PLAN_PRICES = Object.freeze({
  1: Object.freeze({ 1: 170_000, 2: 260_000, 3: 350_000 }),
  2: Object.freeze({ 1: 250_000, 2: 390_000, 3: 485_000 }),
  3: Object.freeze({ 1: 320_000, 2: 500_000, 3: 650_000 }),
});

export const VOLUME_RETAIL_PRICES = Object.freeze({
  economy: 5_000,
  wireguard: 9_000,
  fullTunnel: 7_000,
  national: 6_500,
});

export const VPN_PRICE_DEFAULTS = Object.freeze({
  volume_economy: VOLUME_RETAIL_PRICES.economy,
  volume_wireguard: VOLUME_RETAIL_PRICES.wireguard,
  volume_fullTunnel: VOLUME_RETAIL_PRICES.fullTunnel,
  volume_national: VOLUME_RETAIL_PRICES.national,
  ...Object.fromEntries(Object.entries(UNLIMITED_PLAN_PRICES).flatMap(([months, users]) =>
    Object.entries(users).map(([count, price]) => [`unlimited_${months}_${count}`, price]))),
});

export function volumePriceProfileForServer(server) {
  if (server?.server_type !== "volume") return null;
  const name = `${server.name_fa || ""} ${server.name_en || ""}`
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\u200c/g, " ")
    .replace(/[\u064b-\u065f\u0670]/g, "");
  if (/wire\s*guard|wireguard|وایر\s*گارد/.test(name)) return "wireguard";
  if (/full[\s-]*tunnel|فول\s*تانل/.test(name)) return "fullTunnel";
  if (/national|نت\s*ملی|اینترنت\s*ملی/.test(name)) return "national";
  if (/economic|economy|اقتصادی/.test(name)) return "economy";
  return null;
}

export function volumeRetailPriceForServer(server, prices = VOLUME_RETAIL_PRICES) {
  const profile = volumePriceProfileForServer(server);
  return profile ? prices[profile] : null;
}

export function isUnlimitedVpnServer(server) {
  // `unlimited` is retained as a legacy type so old rows can be deactivated safely during migration.
  return server?.server_type === "unlimited" || server?.server_type === "tunnel";
}

export function vpnUnlimitedPlanPrice(server, months, users, pricing = null) {
  if (!isUnlimitedVpnServer(server) || !Number.isInteger(months) || months < 1 || months > 3 || !Number.isInteger(users) || users < 1 || users > 3) return null;
  if (server?.server_type === "unlimited") return null;
  return pricing?.unlimited?.[months]?.[users] ?? UNLIMITED_PLAN_PRICES[months][users];
}
