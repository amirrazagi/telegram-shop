import test from "node:test";
import assert from "node:assert/strict";
import { countVpnServers, createVpnServer, ensureSchema, listVpnServers, loadVpnPricing, placeVpnOrder, saveVpnPrice } from "../src/db.js";
import { UNLIMITED_PLAN_PRICES, VPN_PRICE_DEFAULTS } from "../src/vpn-pricing.js";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const schema = fs.readFileSync(path.resolve(import.meta.dirname, "../schema.sql"), "utf8");
function d1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schema);
  const stmt = (sql, params = []) => ({
    bind(...args) { return stmt(sql, args); },
    async all() { return { results: sqlite.prepare(sql).all(...params) }; },
    async first() { return sqlite.prepare(sql).get(...params) ?? null; },
    async run() {
      const info = sqlite.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid ?? 0) } };
    },
  });
  return { DB: { prepare: (sql) => stmt(sql) } };
}

test("Unlimited plan price matrix defaults, overrides and checkout use the requested tariffs", async () => {
  const env = d1();
  const defaults = await loadVpnPricing(env);
  assert.deepEqual(defaults.unlimited, UNLIMITED_PLAN_PRICES);
  assert.equal(VPN_PRICE_DEFAULTS.unlimited_1_1, 170_000);
  assert.equal(VPN_PRICE_DEFAULTS.unlimited_3_3, 650_000);
  assert.equal("economy_1_1" in VPN_PRICE_DEFAULTS, false);

  const unlimitedId = await createVpnServer(env, { name_fa: "نامحدود", name_en: "Unlimited", server_type: "tunnel" });
  const volumeId = await createVpnServer(env, { name_fa: "سرور اقتصادی حجمی", name_en: "Economy volume", server_type: "volume" });
  assert.equal(await saveVpnPrice(env, "unlimited_1_1", 123_456), true);
  assert.equal(await saveVpnPrice(env, "volume_economy", 7_654), true);
  assert.equal(await saveVpnPrice(env, "economy_1_1", 1), false);
  assert.equal(await saveVpnPrice(env, "tunnel_1", 1), false);
  assert.equal(await saveVpnPrice(env, "unknown", 1), false);

  const pricing = await loadVpnPricing(env);
  assert.equal(pricing.unlimited[1][1], 123_456);
  assert.equal(pricing.unlimited[1][2], 260_000);
  assert.equal(pricing.unlimited[3][3], 650_000);
  const serverPrice = await env.DB.prepare("SELECT price_per_gb, price_per_day FROM vpn_servers WHERE id = ?").bind(volumeId).first();
  assert.deepEqual({ ...serverPrice }, { price_per_gb: 7_654, price_per_day: 0 });

  await env.DB.prepare("INSERT INTO users (id, first_name) VALUES (?, ?)").bind(42, "Buyer").run();
  const volumeOrder = await placeVpnOrder(env, { userId: 42, serverId: volumeId, gb: 1, days: 1, paymentMethod: "manual" });
  assert.equal(volumeOrder.ok, true);
  assert.equal(volumeOrder.totalPrice, 7_654);
  const order = await placeVpnOrder(env, { userId: 42, serverId: unlimitedId, gb: 0, days: 0, months: 1, users: 1, paymentMethod: "manual" });
  assert.equal(order.ok, true);
  const savedOrder = await env.DB.prepare("SELECT total_price FROM orders WHERE id = ?").bind(order.orderId).first();
  assert.equal(savedOrder.total_price, 123_456);
});

test("Schema migration retires legacy unlimited-economy servers but preserves historical rows", async () => {
  const env = d1();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('vpn_price_economy_1_1', '999999'), ('vpn_price_tunnel_1', '888888')").run();
  const unusedLegacy = await env.DB.prepare(
    `INSERT INTO vpn_servers (name_fa, name_en, server_type, is_active)
     VALUES ('نامحدود اقتصادی بدون سفارش', 'Unused legacy unlimited economy', 'unlimited', 1)`
  ).run();
  const orderedLegacy = await env.DB.prepare(
    `INSERT INTO vpn_servers (name_fa, name_en, server_type, is_active)
     VALUES ('نامحدود اقتصادی دارای سفارش', 'Ordered legacy unlimited economy', 'unlimited', 1)`
  ).run();
  await env.DB.prepare("INSERT INTO users (id, first_name) VALUES (1, 'Buyer')").run();
  await env.DB.prepare("INSERT INTO products (name_fa, name_en, price, stock) VALUES ('Test', 'Test', 0, 1)").run();
  await env.DB.prepare("INSERT INTO orders (user_id, product_id, vpn_server_id) VALUES (1, 1, ?)").bind(orderedLegacy.meta.last_row_id).run();
  await ensureSchema(env);

  assert.equal(await env.DB.prepare("SELECT id FROM vpn_servers WHERE id = ?").bind(unusedLegacy.meta.last_row_id).first(), null);
  const historical = await env.DB.prepare("SELECT is_active FROM vpn_servers WHERE id = ?").bind(orderedLegacy.meta.last_row_id).first();
  assert.equal(historical.is_active, 0);
  assert.equal((await listVpnServers(env, { activeOnly: false })).some((server) => server.id === orderedLegacy.meta.last_row_id), false);
  assert.equal(await countVpnServers(env), 0);
  assert.equal(await env.DB.prepare("SELECT COUNT(*) AS count FROM vpn_servers WHERE server_type = 'unlimited'").first().then((row) => row.count), 1);
  assert.equal(await env.DB.prepare("SELECT COUNT(*) AS count FROM settings WHERE key LIKE 'vpn_price_economy_%' OR key LIKE 'vpn_price_tunnel_%'").first().then((row) => row.count), 0);
});
