// Fixed tariffs for the one-user special tunnel VPN plan, in the configured currency unit.
export const TUNNEL_PLAN_PRICES = Object.freeze({ 1: 280_000, 2: 330_000, 3: 400_000 });

export function isUnlimitedVpnServer(server) {
  return server?.server_type === "unlimited" || server?.server_type === "tunnel";
}

export function isTunnelVpnServer(server) {
  return server?.server_type === "tunnel";
}

export function vpnUnlimitedPlanPrice(server, months, users) {
  if (!Number.isInteger(months) || months < 1 || months > 3) return null;
  if (isTunnelVpnServer(server)) {
    return users === 1 ? TUNNEL_PLAN_PRICES[months] : null;
  }
  if (server?.server_type === "unlimited" && Number.isInteger(users) && users >= 1 && users <= 3) {
    const total = Math.max(0, Number(server.price_per_user_month) || 0) * months * users;
    return Number.isSafeInteger(total) ? total : null;
  }
  return null;
}

export function tunnelTariffSummary(formatPrice = (n) => String(n)) {
  return [1, 2, 3].map((months) => `${months}: ${formatPrice(TUNNEL_PLAN_PRICES[months])}`).join(" • ");
}
