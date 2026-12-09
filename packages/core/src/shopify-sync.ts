import { estimatePackage, evaluateHolds, guardAgainstDoubleShip, SA_CATALOG, type CatalogEntry, type CatalogLine, type HoldReason, type PackageResult, type ShipGuard } from "./catalog";
import type { PaymentMode } from "./types";

/**
 * Shopify Admin GraphQL sync for dispatch.
 * Query fields below were validated against the live store's Admin schema on 9 Dec 2026 (read-only run on one order).
 * fulfillmentCreate input shape (FulfillmentInput.lineItemsByFulfillmentOrder[].fulfillmentOrderId, trackingInfo{company,number,url}, notifyCustomer)
 * was looked up in the same schema. Writes stay off unless SHOPIFY_WRITEBACK=true.
 */

export const ORDER_FIELDS = `id name legacyResourceId createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus paymentGatewayNames tags
 totalOutstandingSet{ shopMoney{ amount } } currentSubtotalPriceSet{ shopMoney{ amount } }
 shippingAddress{ name address1 address2 city province zip phone } phone
 lineItems(first:50){ nodes{ id name sku quantity currentQuantity variantTitle product{ legacyResourceId } originalUnitPriceSet{ shopMoney{ amount } } } }
 fulfillmentOrders(first:10){ nodes{ id status } }
 fulfillments(first:10){ trackingInfo(first:5){ number company url } }`;

export interface ShopifyOrder {
  id: string; name: string; legacyResourceId: string; createdAt: string; cancelledAt: string | null;
  displayFinancialStatus: string | null; displayFulfillmentStatus: string | null; paymentGatewayNames: string[]; tags: string[];
  totalOutstandingSet: { shopMoney: { amount: string } } | null; currentSubtotalPriceSet: { shopMoney: { amount: string } } | null;
  shippingAddress: { name: string | null; address1: string | null; address2: string | null; city: string | null; province: string | null; zip: string | null; phone: string | null } | null;
  phone: string | null;
  lineItems: { nodes: { id: string; name: string; sku: string | null; quantity: number; currentQuantity: number; variantTitle: string | null; product: { legacyResourceId: string } | null; originalUnitPriceSet: { shopMoney: { amount: string } } }[] };
  fulfillmentOrders: { nodes: { id: string; status: string }[] };
  fulfillments: { trackingInfo: { number: string | null; company: string | null; url: string | null }[] }[];
}

export interface ShopifyClientConfig {
  shopDomain: string; apiVersion: string; fetchImpl?: typeof fetch; writebackEnabled: boolean;
  /** Legacy admin-created custom app token (static). */
  accessToken?: string;
  /** Dev Dashboard app (2026+): exchanged for a 24h token via the client credentials grant. */
  clientId?: string; clientSecret?: string;
  now?: () => number;
}

/** Process-wide cache so every request reuses one 24h token per app+shop. */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();
export const _clearShopifyTokenCache = () => tokenCache.clear();

export class ShopifyClient {
  private f: typeof fetch;
  constructor(private cfg: ShopifyClientConfig) {
    const hasCreds = !!cfg.accessToken || (!!cfg.clientId && !!cfg.clientSecret);
    if (!cfg.shopDomain || !hasCreds || !cfg.apiVersion) throw new Error("Shopify domain, credentials (token or client id+secret) and pinned API version are required");
    this.f = cfg.fetchImpl ?? fetch;
  }
  /** Static token, or a cached client-credentials token refreshed 10 minutes before expiry. */
  async token(): Promise<string> {
    if (this.cfg.accessToken) return this.cfg.accessToken;
    const now = (this.cfg.now ?? Date.now)();
    const key = `${this.cfg.shopDomain}|${this.cfg.clientId}`;
    const hit = tokenCache.get(key);
    if (hit && hit.expiresAt - 10 * 60e3 > now) return hit.token;
    const res = await this.f(`https://${this.cfg.shopDomain}/admin/oauth/access_token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.cfg.clientId!, client_secret: this.cfg.clientSecret! }).toString() });
    const raw = await res.text().catch(() => "");
    let body: { access_token?: string; expires_in?: number; error?: string; error_description?: string; errors?: unknown } = {};
    try { body = JSON.parse(raw) as typeof body; } catch { /* non-JSON */ }
    if (!res.ok || !body.access_token) {
      const why = body.error_description ?? body.error ?? (body.errors ? JSON.stringify(body.errors) : raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200));
      throw new Error(`Shopify token ${res.status} from ${this.cfg.shopDomain}: ${why || "client credentials grant failed"}`);
    }
    tokenCache.set(key, { token: body.access_token, expiresAt: now + (body.expires_in ?? 86399) * 1000 });
    return body.access_token;
  }
  async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const tok = await this.token();
    const res = await this.f(`https://${this.cfg.shopDomain}/admin/api/${this.cfg.apiVersion}/graphql.json`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": tok }, body: JSON.stringify({ query, variables }) });
    const body = await res.json() as { data?: T; errors?: { message: string }[] };
    if (!res.ok || body.errors?.length) throw new Error(`Shopify ${res.status}: ${body.errors?.map(e => e.message).join("; ") ?? "request failed"}`);
    return body.data as T;
  }

  /** Unfulfilled, open orders created in [fromIso, toIso). Paginates fully. */
  async unfulfilledOrders(fromIso: string, toIso: string): Promise<ShopifyOrder[]> {
    const q = `query($after:String,$q:String!){ orders(first:100, after:$after, sortKey:CREATED_AT, query:$q){ nodes{ ${ORDER_FIELDS} } pageInfo{ hasNextPage endCursor } } }`;
    const search = `created_at:>='${fromIso}' AND created_at:<'${toIso}' AND fulfillment_status:unfulfilled AND status:open`;
    const out: ShopifyOrder[] = []; let after: string | null = null;
    for (let guard = 0; guard < 100; guard++) {
      const d: { orders: { nodes: ShopifyOrder[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await this.gql(q, { after, q: search });
      out.push(...d.orders.nodes);
      if (!d.orders.pageInfo.hasNextPage) break;
      after = d.orders.pageInfo.endCursor;
    }
    return out;
  }

  /** Fresh read of one order — used right before booking and before writeback. */
  async orderById(gid: string): Promise<ShopifyOrder | null> {
    const d = await this.gql<{ order: ShopifyOrder | null }>(`query($id:ID!){ order(id:$id){ ${ORDER_FIELDS} } }`, { id: gid });
    return d.order;
  }

  /** Marks the order fulfilled with our AWB. Re-reads the order first and refuses if it already has tracking / is fulfilled. */
  async fulfillWithTracking(gid: string, t: { awb: string; company: string; url: string }, notifyCustomer: boolean): Promise<{ ok: true; fulfillmentId: string } | { ok: false; reason: string }> {
    if (!this.cfg.writebackEnabled) return { ok: false, reason: "SHOPIFY_WRITEBACK switch off" };
    const fresh = await this.orderById(gid);
    if (!fresh) return { ok: false, reason: "Order not found" };
    const g = guardAgainstDoubleShip(fulfillmentView(fresh));
    if (!g.ok) return { ok: false, reason: g.detail };
    const open = fresh.fulfillmentOrders.nodes.filter(f => f.status === "OPEN" || f.status === "IN_PROGRESS");
    if (!open.length) return { ok: false, reason: "No open fulfillment order" };
    const m = `mutation($f:FulfillmentInput!){ fulfillmentCreate(fulfillment:$f){ fulfillment{ id status } userErrors{ field message } } }`;
    const d = await this.gql<{ fulfillmentCreate: { fulfillment: { id: string } | null; userErrors: { field: string[] | null; message: string }[] } }>(m, {
      f: { notifyCustomer, trackingInfo: { company: t.company, number: t.awb, url: t.url }, lineItemsByFulfillmentOrder: open.map(o => ({ fulfillmentOrderId: o.id })) } });
    const errs = d.fulfillmentCreate.userErrors;
    if (errs.length || !d.fulfillmentCreate.fulfillment) return { ok: false, reason: errs.map(e => e.message).join("; ") || "No fulfillment returned" };
    return { ok: true, fulfillmentId: d.fulfillmentCreate.fulfillment.id };
  }
}

export const fulfillmentView = (o: ShopifyOrder) => ({
  name: o.name, cancelledAt: o.cancelledAt, displayFulfillmentStatus: o.displayFulfillmentStatus,
  trackingNumbers: o.fulfillments.flatMap(f => f.trackingInfo.map(t => t.number).filter((n): n is string => !!n)),
});

const amt = (m: { shopMoney: { amount: string } } | null | undefined) => (m ? Math.round(Number(m.shopMoney.amount) * 100) : 0);

/** COD when a COD gateway was used and money is still outstanding; outstanding amount is what the courier collects. */
export function paymentOf(o: ShopifyOrder): { payment: PaymentMode; codAmountPaise: number } {
  const outstanding = amt(o.totalOutstandingSet);
  const codGw = o.paymentGatewayNames.some(g => /cash on delivery|\bcod\b/i.test(g));
  return codGw && outstanding > 0 ? { payment: "COD", codAmountPaise: outstanding } : { payment: "PREPAID", codAmountPaise: 0 };
}

export interface DispatchCandidate {
  orderGid: string; name: string; createdAt: string;
  status: "READY" | "REVIEW" | "HOLD" | "BLOCKED";
  holds: HoldReason[]; guard: ShipGuard; packing: PackageResult; problems: string[];
  payment: PaymentMode; codAmountPaise: number;
  destination: { name: string; line1: string; city: string; state: string; pincode: string; phone: string } | null;
  items: { name: string; sku: string; units: number; sellingPriceRupees: number }[]; subTotalRupees: number;
}

/** READY = can be booked as-is; REVIEW = packing is an estimate; HOLD = business rule; BLOCKED = already shipped/cancelled or bad data. */
export function toDispatchCandidate(o: ShopifyOrder, catalog: readonly CatalogEntry[] = SA_CATALOG): DispatchCandidate {
  const live = o.lineItems.nodes.filter(l => l.currentQuantity > 0);
  const lines: CatalogLine[] = live.map(l => ({ productId: l.product?.legacyResourceId ?? null, variantTitle: l.variantTitle, qty: l.currentQuantity }));
  const holds = evaluateHolds(lines, catalog);
  const guard = guardAgainstDoubleShip(fulfillmentView(o));
  const packing = estimatePackage(lines, catalog);
  const a = o.shippingAddress; const problems: string[] = [];
  const phone = (a?.phone ?? o.phone ?? "").replace(/\D/g, "").slice(-10);
  if (!a?.zip || !/^\d{6}$/.test(a.zip.trim())) problems.push("Invalid or missing pincode");
  if (phone.length !== 10) problems.push("Invalid or missing phone");
  if (!a?.address1) problems.push("Missing address");
  const destination = a ? { name: a.name ?? "", line1: [a.address1, a.address2].filter(Boolean).join(", "), city: a.city ?? "", state: a.province ?? "", pincode: (a.zip ?? "").trim(), phone } : null;
  const { payment, codAmountPaise } = paymentOf(o);
  const status: DispatchCandidate["status"] = !guard.ok || problems.length ? "BLOCKED" : holds.length ? "HOLD" : !packing.ok || packing.basis === "ESTIMATE" ? "REVIEW" : "READY";
  return { orderGid: o.id, name: o.name, createdAt: o.createdAt, status, holds, guard, packing, problems, payment, codAmountPaise, destination,
    items: live.map(l => ({ name: l.name, sku: l.sku ?? "", units: l.currentQuantity, sellingPriceRupees: amt(l.originalUnitPriceSet) / 100 })),
    subTotalRupees: amt(o.currentSubtotalPriceSet) / 100 };
}

/** Our public tracking page link for Shopify fulfillment (Meta WhatsApp message picks this up). */
export const trackingUrlFor = (base: string, awb: string) => `${base.replace(/\/$/, "")}?awb=${encodeURIComponent(awb)}`;

export function shopifyFromEnv(env: Record<string, string | undefined>): ShopifyClient | null {
  const clean = (x?: string) => x?.trim() || undefined;
  const d = clean(env.SHOPIFY_SHOP_DOMAIN)?.replace(/^https?:\/\//, "").replace(/\/.*$/, ""), t = clean(env.SHOPIFY_ADMIN_ACCESS_TOKEN), v = clean(env.SHOPIFY_API_VERSION);
  const id = clean(env.SHOPIFY_CLIENT_ID), secret = clean(env.SHOPIFY_CLIENT_SECRET);
  if (!d || !v || !(t || (id && secret))) return null;
  return new ShopifyClient({ shopDomain: d, apiVersion: v, writebackEnabled: env.SHOPIFY_WRITEBACK === "true",
    ...(t ? { accessToken: t } : { clientId: id, clientSecret: secret }) });
}
