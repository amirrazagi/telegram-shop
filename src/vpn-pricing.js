// Fixed VPN retail prices (Toman) are defaults; admins can override them from the VPN tariff panel.
export const ECONOMY_PLAN_PRICES = Object.freeze({
  1: Object.freeze({ 1: 100_000, 2: 200_000, 3: 247_000 }),
  2: Object.freeze({ 1: 189_000, 2: 269_000, 3: 339_000 }),
  3: Object.freeze({ 1: 259_000, 2: 369_000, 3: 459_000 }),
});
export const TUNNEL_PLAN_PRICES = Object.freeze({ 1: 169_000, 2: 289_000, 3: 389_000 });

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
  ...Object.fromEntries(Object.entries(ECONOMY_PLAN_PRICES).flatMap(([months, users]) =>
    Object.entries(users).map(([count, price]) => [`economy_${months}_${count}`, price]))),
  ...Object.fromEntries(Object.entries(TUNNEL_PLAN_PRICES).map(([months, price]) => [`tunnel_${months}`, price])),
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
  return server?.server_type === "unlimited" || server?.server_type === "tunnel";
}

export function isTunnelVpnServer(server) {
  return server?.server_type === "tunnel";
}

export function vpnUnlimitedPlanPrice(server, months, users, pricing = null) {
  if (!Number.isInteger(months) || months < 1 || months > 3 || !Number.isInteger(users)) return null;
  if (isTunnelVpnServer(server)) {
    return users === 1 ? (pricing?.tunnel?.[months] ?? TUNNEL_PLAN_PRICES[months]) : null;
  }
  if (server?.server_type === "unlimited" && users >= 1 && users <= 3) {
    return pricing?.economy?.[months]?.[users] ?? ECONOMY_PLAN_PRICES[months][users];
  }
  return null;
}
