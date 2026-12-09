import { describe, expect, it } from "vitest";
import { _clearShopifyTokenCache, paymentOf, ShopifyClient, shopifyFromEnv, toDispatchCandidate, trackingUrlFor, type ShopifyOrder } from "../src";

const order = (o: Partial<ShopifyOrder> = {}): ShopifyOrder => ({
  id: "gid://shopify/Order/1", name: "SA70001", legacyResourceId: "1", createdAt: "2026-12-08T11:21:09Z", cancelledAt: null,
  displayFinancialStatus: "PENDING", displayFulfillmentStatus: "UNFULFILLED", paymentGatewayNames: ["Cash on Delivery (COD)"], tags: ["COD"],
  totalOutstandingSet: { shopMoney: { amount: "529.0" } }, currentSubtotalPriceSet: { shopMoney: { amount: "499.0" } },
  shippingAddress: { name: "Test Customer", address1: "#1 Main Road", address2: "Near Temple", city: "Bangalore", province: "Karnataka", zip: "560040", phone: "+919000000001" },
  phone: null,
  lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", name: "(Kannada) Hanuman Chalisa - 2", sku: "HC-KAN-PDL-1", quantity: 1, currentQuantity: 1, variantTitle: "2", product: { legacyResourceId: "10334790058271" }, originalUnitPriceSet: { shopMoney: { amount: "499.0" } } }] },
  fulfillmentOrders: { nodes: [{ id: "gid://shopify/FulfillmentOrder/1", status: "OPEN" }] },
  fulfillments: [], ...o });

describe("dispatch candidate", () => {
  it("clean COD order is READY with sheet packing and outstanding as COD amount", () => {
    const c = toDispatchCandidate(order());
    expect(c.status).toBe("READY");
    expect(c).toMatchObject({ payment: "COD", codAmountPaise: 52900, destination: { line1: "#1 Main Road, Near Temple", pincode: "560040", phone: "9000000001", state: "Karnataka" } });
    expect(c.packing).toMatchObject({ ok: true, weightG: 200, basis: "SHEET" });
    expect(c.items[0]).toEqual({ name: "(Kannada) Hanuman Chalisa - 2", sku: "HC-KAN-PDL-1", units: 1, sellingPriceRupees: 499 });
  });
  it("already has another courier's tracking → BLOCKED", () => {
    const c = toDispatchCandidate(order({ fulfillments: [{ trackingInfo: [{ number: "80211903553", company: "bluedart", url: null }] }] }));
    expect(c.status).toBe("BLOCKED"); expect(c.guard).toMatchObject({ ok: false, reason: "HAS_TRACKING" });
  });
  it("regional calendar → HOLD; removed lines are ignored", () => {
    const li = (id: string, pid: string, cur: number) => ({ id, name: "x", sku: null, quantity: 1, currentQuantity: cur, variantTitle: "Pack of 1", product: { legacyResourceId: pid }, originalUnitPriceSet: { shopMoney: { amount: "349" } } });
    expect(toDispatchCandidate(order({ lineItems: { nodes: [li("a", "10303987450143", 1), li("b", "10706342674719", 1)] } })).status).toBe("HOLD");
    expect(toDispatchCandidate(order({ lineItems: { nodes: [li("a", "10303987450143", 1), li("b", "10706342674719", 0)] } })).status).toBe("READY");
  });
  it("mixed packing → REVIEW; bad pincode/phone → BLOCKED", () => {
    const li = (pid: string, vt: string) => ({ id: pid, name: "x", sku: null, quantity: 1, currentQuantity: 1, variantTitle: vt, product: { legacyResourceId: pid }, originalUnitPriceSet: { shopMoney: { amount: "1" } } });
    expect(toDispatchCandidate(order({ lineItems: { nodes: [li("10531227304223", "1"), li("10334790058271", "2")] } })).status).toBe("REVIEW");
    const bad = toDispatchCandidate(order({ shippingAddress: { name: "x", address1: "a", address2: null, city: "c", province: "p", zip: "5600", phone: "123" } }));
    expect(bad.status).toBe("BLOCKED"); expect(bad.problems).toEqual(["Invalid or missing pincode", "Invalid or missing phone"]);
  });
  it("prepaid and fully-paid COD-gateway orders ship as PREPAID", () => {
    expect(paymentOf(order({ paymentGatewayNames: ["Easebuzz"], totalOutstandingSet: { shopMoney: { amount: "0.0" } } }))).toEqual({ payment: "PREPAID", codAmountPaise: 0 });
    expect(paymentOf(order({ totalOutstandingSet: { shopMoney: { amount: "0.0" } } }))).toEqual({ payment: "PREPAID", codAmountPaise: 0 });
  });
});

describe("client", () => {
  const fake = (responses: unknown[]) => {
    const calls: any[] = [];
    const f = (async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers });
      return { ok: true, status: 200, json: async () => responses.shift() } as Response; }) as unknown as typeof fetch;
    return { f, calls };
  };
  it("pins API version, sends token header, paginates", async () => {
    const { f, calls } = fake([
      { data: { orders: { nodes: [order()], pageInfo: { hasNextPage: true, endCursor: "c1" } } } },
      { data: { orders: { nodes: [order({ name: "SA70002" })], pageInfo: { hasNextPage: false, endCursor: null } } } }]);
    const c = new ShopifyClient({ shopDomain: "x.myshopify.com", accessToken: "tok", apiVersion: "2026-01", fetchImpl: f, writebackEnabled: false });
    const list = await c.unfulfilledOrders("2026-12-06T18:30:00Z", "2026-12-08T18:30:00Z");
    expect(list.map(o => o.name)).toEqual(["SA70001", "SA70002"]);
    expect(calls[0].url).toBe("https://x.myshopify.com/admin/api/2026-01/graphql.json");
    expect(calls[0].headers["X-Shopify-Access-Token"]).toBe("tok");
    expect(calls[1].body.variables.after).toBe("c1");
    expect(calls[0].body.variables.q).toContain("fulfillment_status:unfulfilled");
  });
  it("writeback off → no call", async () => {
    const { f, calls } = fake([]);
    const c = new ShopifyClient({ shopDomain: "x", accessToken: "t", apiVersion: "v", fetchImpl: f, writebackEnabled: false });
    expect(await c.fulfillWithTracking("gid", { awb: "1", company: "Delhivery", url: "u" }, false)).toEqual({ ok: false, reason: "SHOPIFY_WRITEBACK switch off" });
    expect(calls).toHaveLength(0);
  });
  it("writeback re-reads the order and refuses if it already has tracking", async () => {
    const { f, calls } = fake([{ data: { order: order({ fulfillments: [{ trackingInfo: [{ number: "X1", company: "Delhivery", url: null }] }] }) } }]);
    const c = new ShopifyClient({ shopDomain: "x", accessToken: "t", apiVersion: "v", fetchImpl: f, writebackEnabled: true });
    const r = await c.fulfillWithTracking("gid://shopify/Order/1", { awb: "AWB1", company: "Delhivery", url: "u" }, false);
    expect(r).toMatchObject({ ok: false }); expect(calls).toHaveLength(1);
  });
  it("writeback creates fulfillment on open fulfillment orders with our tracking link", async () => {
    const { f, calls } = fake([{ data: { order: order() } }, { data: { fulfillmentCreate: { fulfillment: { id: "gid://shopify/Fulfillment/9", status: "SUCCESS" }, userErrors: [] } } }]);
    const c = new ShopifyClient({ shopDomain: "x", accessToken: "t", apiVersion: "v", fetchImpl: f, writebackEnabled: true });
    const url = trackingUrlFor("https://sanskritagain.com/track/", "AWB1");
    expect(url).toBe("https://sanskritagain.com/track?awb=AWB1");
    expect(await c.fulfillWithTracking("gid://shopify/Order/1", { awb: "AWB1", company: "Delhivery", url }, true)).toEqual({ ok: true, fulfillmentId: "gid://shopify/Fulfillment/9" });
    expect(calls[1].body.variables.f).toEqual({ notifyCustomer: true, trackingInfo: { company: "Delhivery", number: "AWB1", url }, lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: "gid://shopify/FulfillmentOrder/1" }] });
  });
  it("env needs a pinned API version", () => {
    expect(shopifyFromEnv({ SHOPIFY_SHOP_DOMAIN: "x", SHOPIFY_ADMIN_ACCESS_TOKEN: "t" })).toBeNull();
  });
});

describe("Shopify client credentials (Dev Dashboard app)", () => {
  const okGql = () => ({ ok: true, status: 200, json: async () => ({ data: { shop: { name: "x" } } }) });
  it("exchanges client id+secret once and reuses the cached token", async () => {
    _clearShopifyTokenCache();
    const calls: { url: string; init: any }[] = [];
    const f = (async (url: string, init: any) => { calls.push({ url, init });
      if (url.endsWith("/admin/oauth/access_token")) return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: "shpat_x", expires_in: 86399 }) };
      return okGql(); }) as unknown as typeof fetch;
    let t = 1_000_000;
    const c = new ShopifyClient({ shopDomain: "s.myshopify.com", clientId: "cid", clientSecret: "sec", apiVersion: "2026-01", fetchImpl: f, writebackEnabled: false, now: () => t });
    await c.gql("{shop{name}}"); await c.gql("{shop{name}}");
    expect(calls.filter(x => x.url.endsWith("/access_token")).length).toBe(1);
    expect(calls[0]!.init.body).toContain("grant_type=client_credentials");
    expect(calls[1]!.init.headers["X-Shopify-Access-Token"]).toBe("shpat_x");
    t += 86399 * 1000; // past expiry → refresh
    await c.gql("{shop{name}}");
    expect(calls.filter(x => x.url.endsWith("/access_token")).length).toBe(2);
  });
  it("fails closed when the grant is refused", async () => {
    _clearShopifyTokenCache();
    const f = (async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: "shop_not_permitted" }) })) as unknown as typeof fetch;
    const c = new ShopifyClient({ shopDomain: "s", clientId: "a", clientSecret: "b", apiVersion: "v", fetchImpl: f, writebackEnabled: false });
    await expect(c.gql("{shop{name}}")).rejects.toThrow(/shop_not_permitted/);
  });
  it("shopifyFromEnv accepts client id+secret", () => {
    expect(shopifyFromEnv({ SHOPIFY_SHOP_DOMAIN: "x", SHOPIFY_API_VERSION: "v", SHOPIFY_CLIENT_ID: "a", SHOPIFY_CLIENT_SECRET: "b" })).not.toBeNull();
    expect(shopifyFromEnv({ SHOPIFY_SHOP_DOMAIN: "x", SHOPIFY_API_VERSION: "v", SHOPIFY_CLIENT_ID: "a" })).toBeNull();
  });
});

describe("Shopify token diagnostics", () => {
  it("surfaces a non-JSON error body and trims env values", async () => {
    _clearShopifyTokenCache();
    const seen: string[] = [];
    const f = (async (url: string, init: any) => { seen.push(url, String(init.body)); return { ok: false, status: 400, text: async () => "<html><body><h1>Oauth error invalid_request: bad client</h1></body></html>" }; }) as unknown as typeof fetch;
    const c = shopifyFromEnv({ SHOPIFY_SHOP_DOMAIN: " https://s.myshopify.com/ ", SHOPIFY_API_VERSION: "2026-01", SHOPIFY_CLIENT_ID: " cid \n", SHOPIFY_CLIENT_SECRET: "sec " })!;
    (c as any).f = f;
    await expect(c.gql("{shop{name}}")).rejects.toThrow(/invalid_request: bad client/);
    expect(seen[0]).toBe("https://s.myshopify.com/admin/oauth/access_token");
    expect(seen[1]).toContain("client_id=cid&client_secret=sec");
  });
});
