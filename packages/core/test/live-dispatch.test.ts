import { describe, expect, it } from "vitest";
import { bulkDispatch, MemoryLedger, SimulatedCarrier, type ShopifyClient, type ShopifyOrder } from "../src";

const NOW = new Date("2026-12-09T05:00:00Z");
const li = (pid: string, vt = "Pack of 1", cur = 1) => ({ id: `li-${pid}`, name: "Item", sku: "SKU", quantity: cur, currentQuantity: cur, variantTitle: vt, product: { legacyResourceId: pid }, originalUnitPriceSet: { shopMoney: { amount: "299" } } });
const order = (name: string, o: Partial<ShopifyOrder> = {}): ShopifyOrder => ({
  id: `gid://shopify/Order/${name}`, name, legacyResourceId: name, createdAt: "2026-12-08T10:00:00Z", cancelledAt: null,
  displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED", paymentGatewayNames: ["Easebuzz"], tags: [],
  totalOutstandingSet: { shopMoney: { amount: "0" } }, currentSubtotalPriceSet: { shopMoney: { amount: "299" } },
  shippingAddress: { name: "C", address1: "A1", address2: null, city: "Pune", province: "MH", zip: "411001", phone: "9000000000" }, phone: null,
  lineItems: { nodes: [li("10303987450143")] }, fulfillmentOrders: { nodes: [{ id: `fo-${name}`, status: "OPEN" }] }, fulfillments: [], ...o });

function fakeShopify(orders: Record<string, ShopifyOrder>) {
  const fulfilled: { gid: string; awb: string; url: string }[] = [];
  const client = {
    orderById: async (gid: string) => Object.values(orders).find(o => o.id === gid) ?? null,
    fulfillWithTracking: async (gid: string, t: { awb: string; url: string }) => { fulfilled.push({ gid, awb: t.awb, url: t.url }); return { ok: true as const, fulfillmentId: "f1" }; },
  } as unknown as ShopifyClient;
  return { client, fulfilled };
}

const run = (gids: string[], orders: Record<string, ShopifyOrder>, ledger = new MemoryLedger(), includeReview = false) => {
  const { client, fulfilled } = fakeShopify(orders);
  const adapter = new SimulatedCarrier("DELHIVERY", new Set(["book", "reconcileByReference"]));
  return { fulfilled, adapter, p: bulkDispatch({ orderGids: gids, includeReview, shopify: client, adapter, ledger, service: { serviceId: "delhivery", carrierLabel: "Delhivery" },
    pickupWarehouseId: "jaipur", trackingBase: "https://sanskritagain.com/track", notifyCustomer: true, owner: "yuvraj", now: NOW, liveWriteEnabled: true }) };
};

describe("bulk dispatch", () => {
  it("books READY orders, fulfils with our tracking link", async () => {
    const os = { a: order("SA1") };
    const { p, fulfilled } = run([os.a.id], os);
    const r = await p;
    expect(r[0]).toMatchObject({ order: "SA1", ok: true, stage: "FULFILLED" });
    expect(fulfilled[0]!.url).toBe(`https://sanskritagain.com/track?awb=${r[0]!.awb}`);
  });
  it("skips orders that got tracking since the page loaded, holds, and estimates unless allowed", async () => {
    const os = {
      shipped: order("SA2", { fulfillments: [{ trackingInfo: [{ number: "80211903553", company: "bluedart", url: null }] }] }),
      hold: order("SA3", { lineItems: { nodes: [li("10706342674719")] } }),
      review: order("SA4", { lineItems: { nodes: [li("10531227304223", "1"), li("10334790058271", "2")] } }),
    };
    const { p, adapter } = run([os.shipped.id, os.hold.id, os.review.id], os);
    const r = await p;
    expect(r.map(x => [x.order, x.stage])).toEqual([["SA2", "SKIPPED"], ["SA3", "SKIPPED"], ["SA4", "SKIPPED"]]);
    expect(r[0]!.message).toMatch(/already has tracking/);
    expect(r[1]!.message).toMatch(/REGIONAL_CALENDAR/);
    expect(adapter.calls).toBe(0);
  });
  it("REVIEW orders book when owner ticks include-review", async () => {
    const os = { review: order("SA4", { lineItems: { nodes: [li("10531227304223", "1"), li("10334790058271", "2")] } }) };
    const { p } = run([os.review.id], os, new MemoryLedger(), true);
    expect((await p)[0]).toMatchObject({ ok: true, stage: "FULFILLED" });
  });
  it("double click in the same process never books twice", async () => {
    const os = { a: order("SA5") }; const ledger = new MemoryLedger();
    const first = run([os.a.id], os, ledger); const r1 = await first.p;
    const second = run([os.a.id], os, ledger); const r2 = await second.p;
    expect(r2[0]).toMatchObject({ awb: r1[0]!.awb, reused: true });
    expect(second.adapter.calls).toBe(0);
  });
  it("order missing in Shopify is skipped", async () => {
    const { p } = run(["gid://shopify/Order/404"], {});
    expect((await p)[0]).toMatchObject({ ok: false, stage: "SKIPPED" });
  });
});
