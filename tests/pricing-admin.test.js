import test from "node:test";
import assert from "node:assert/strict";
import { createVpnServer, loadVpnPricing, placeVpnOrder, saveVpnPrice } from "../src/db.js";
import { VPN_PRICE_DEFAULTS } from "../src/vpn-pricing.js";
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

test("VPN admin price overrides persist, affect volume servers and unlimited orders, and defaults remain unchanged", async () => {
  const env = d1();
  const defaults = await loadVpnPricing(env);
  assert.equal(defaults.economy[1][1], VPN_PRICE_DEFAULTS.economy_1_1);
  assert.equal(defaults.tunnel[1], VPN_PRICE_DEFAULTS.tunnel_1);

  const economyId = await createVpnServer(env, { name_fa: "پلن نامحدود تست", name_en: "Test unlimited", server_type: "unlimited" });
  const volumeId = await createVpnServer(env, { name_fa: "سرور اقتصادی تست", name_en: "Economy test", server_type: "volume" });
  assert.equal(await saveVpnPrice(env, "economy_1_1", 123456), true);
  assert.equal(await saveVpnPrice(env, "volume_economy", 7654), true);
  assert.equal(await saveVpnPrice(env, "unknown", 1), false);

  const pricing = await loadVpnPricing(env);
  assert.equal(pricing.economy[1][1], 123456);
  assert.equal(pricing.economy[1][2], VPN_PRICE_DEFAULTS.economy_1_2);
  assert.equal(pricing.tunnel[1], VPN_PRICE_DEFAULTS.tunnel_1);
  const serverPrice = await env.DB.prepare("SELECT price_per_gb, price_per_day FROM vpn_servers WHERE id = ?").bind(volumeId).first();
  assert.deepEqual({ ...serverPrice }, { price_per_gb: 7654, price_per_day: 0 });

  await env.DB.prepare("INSERT INTO users (id, first_name) VALUES (?, ?)").bind(42, "Buyer").run();
  const volumeOrder = await placeVpnOrder(env, { userId: 42, serverId: volumeId, gb: 1, days: 1, paymentMethod: "manual" });
  assert.equal(volumeOrder.ok, true);
  assert.equal(volumeOrder.totalPrice, 7654);
  const order = await placeVpnOrder(env, { userId: 42, serverId: economyId, gb: 0, days: 0, months: 1, users: 1, paymentMethod: "manual" });
  assert.equal(order.ok, true);
  const savedOrder = await env.DB.prepare("SELECT total_price FROM orders WHERE id = ?").bind(order.orderId).first();
  assert.equal(savedOrder.total_price, 123456);
});
