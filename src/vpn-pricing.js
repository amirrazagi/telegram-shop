// Fixed VPN plan tariffs, stored as Toman amounts.
export const ECONOMY_PLAN_PRICES = Object.freeze({
  1: Object.freeze({ 1: 100_000, 2: 140_000, 3: 175_000 }),
  2: Object.freeze({ 1: 200_000, 2: 245_000, 3: 285_000 }),
  3: Object.freeze({ 1: 255_000, 2: 310_000, 3: 370_000 }),
});
export const TUNNEL_PLAN_PRICES = Object.freeze({ 1: 280_000, 2: 330_000, 3: 400_000 });

export function isUnlimitedVpnServer(server) {
  return server?.server_type === "unlimited" || server?.server_type === "tunnel";
}

export function isTunnelVpnServer(server) {
  return server?.server_type === "tunnel";
}

export function vpnUnlimitedPlanPrice(server, months, users) {
  if (!Number.isInteger(months) || months < 1 || months > 3 || !Number.isInteger(users)) return null;
  if (isTunnelVpnServer(server)) {
    return users === 1 ? TUNNEL_PLAN_PRICES[months] : null;
  }
  if (server?.server_type === "unlimited" && users >= 1 && users <= 3) {
    return ECONOMY_PLAN_PRICES[months][users];
  }
  return null;
}
