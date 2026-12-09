import type { ShipmentSnapshot } from "../approval";
import type { Carrier, IntegrationMode } from "../types";
import type { CanonicalStatus, TrackingEvent } from "../tracking";
import { CarrierRejected, CarrierTimeout, NotSupported, type BookResult, type Capability, type CarrierAdapter, type ReconcileResult } from "./types";

/**
 * Velocity Shipping aggregator adapter — books Blue Dart (and others) through one Velocity account.
 *
 * Contract source: Velocity public API docs (shipping-faq.vercel.app/shipping-faq/api/*), read 9 Dec 2026:
 *  - Auth: dashboard-generated API key (Settings → API Keys, valid ≤365 days), header "Authorization: Bearer <key>"
 *  - Base: https://shazam.velocity.in
 *  - Serviceability  POST /custom/api/v1/serviceability {from,to,payment_mode:"cod"|"prepaid",shipment_type:"forward"} → result.serviceability_results[{carrier_id,carrier_name}]
 *  - Create order    POST /custom/api/v1/forward-order            → payload.shipment_id
 *  - Assign courier  POST /custom/api/v1/forward-order-shipment {shipment_id, carrier_id} → payload.{awb_code,courier_name,label_url}
 *  - Tracking        POST /custom/api/v1/order-tracking {awbs[] ≤50} → result[awb].tracking_data.{shipment_status, shipment_track_activities[{date,activity,location}], label_url, track_url}
 *  - Shipments list  POST /custom/api/v1/shipments {order_display_id[]} → data[].attributes.{tracking_number,status,order.display_id}
 *  - Errors: 400 validation, 401 auth, 422 business rule, 500 server
 * NOT documented: weight unit (sample 0.50 → assumed kg), mandatory flags, duplicate order_id behaviour, error body.
 * Treat as CONTRACT_UNVERIFIED: confirm on a real account in LIVE_READ before LIVE_WRITE.
 */

export const VELOCITY_BASE = "https://shazam.velocity.in";

export interface VelocityOrderMeta {
  orderDate: Date;
  items: { name: string; sku: string; units: number; sellingPriceRupees: number }[];
  subTotalRupees: number;
}

export interface VelocityConfig {
  mode: IntegrationMode;
  apiKey: string;                       // env/secret manager only; never logged
  baseUrl?: string;
  warehouseId: string;                  // Velocity warehouse id for the Jaipur pickup
  pickupLocation: string;               // pickup location name as registered on Velocity
  /** serviceId → Velocity carrier_id (from the serviceability API on the live account). Unmapped service = refuse to book. */
  carrierIdByService: Record<string, string>;
  /** Line items + invoice value; kept outside the approval snapshot. Required for booking. */
  orderMeta: (s: ShipmentSnapshot) => VelocityOrderMeta;
  physicalCarrier?: Carrier;            // reported carrier; Velocity is the transport layer
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const istStamp = (d: Date) => {
  const t = new Date(d.getTime() + 330 * 60000).toISOString(); // shift to IST
  return `${t.slice(0, 10)} ${t.slice(11, 16)}`;                // "YYYY-MM-DD HH:mm"
};

export function buildVelocityOrder(s: ShipmentSnapshot, cfg: Pick<VelocityConfig, "warehouseId" | "pickupLocation">, meta: VelocityOrderMeta): Record<string, unknown> {
  if (!meta.items.length) throw new CarrierRejected("VELOCITY_NO_ITEMS", "Order has no line items for Velocity", false);
  return {
    order_id: s.businessRef,
    order_date: istStamp(meta.orderDate),
    billing_customer_name: s.destination.name,
    billing_address: s.destination.line1,
    billing_city: s.destination.city,
    billing_pincode: s.destination.pincode,
    billing_state: s.destination.state,
    billing_country: "India",
    billing_phone: s.destination.phone,
    shipping_is_billing: true,
    print_label: true,
    order_items: meta.items.map(i => ({ name: i.name, sku: i.sku, units: i.units, selling_price: i.sellingPriceRupees })),
    payment_method: s.payment === "COD" ? "COD" : "PREPAID",
    sub_total: meta.subTotalRupees,
    cod_collectible: s.payment === "COD" ? Math.round(s.codAmountPaise) / 100 : 0,
    shipping_charges: 0,
    length: s.box.lengthCm,
    breadth: s.box.breadthCm,
    height: s.box.heightCm,
    weight: Math.round(s.packedWeightG) / 1000, // ASSUMED kg (doc sample 0.50); verify on live account
    pickup_location: cfg.pickupLocation,
    warehouse_id: cfg.warehouseId,
  };
}

type Wrapped = { status?: number | string; payload?: Record<string, unknown>; message?: string; error?: string; errors?: unknown };
const okStatus = (r: Wrapped | null) => r?.status === 1 || r?.status === "1" || String(r?.status ?? "").toUpperCase() === "SUCCESS";

export function parseCreateOrder(raw: unknown): { shipmentId: string } {
  const r = raw as Wrapped | null;
  const id = r?.payload?.shipment_id;
  if (okStatus(r) && id) return { shipmentId: String(id) };
  throw new CarrierRejected("VELOCITY_ORDER_REJECTED", String(r?.message ?? r?.error ?? JSON.stringify(r?.errors ?? r)).slice(0, 300), false);
}

export function parseAssign(raw: unknown): { awb: string; courier: string | null; labelUrl: string | null } {
  const r = raw as Wrapped | null;
  const p = r?.payload ?? {};
  const awb = p.awb_code;
  if (okStatus(r) && awb) return { awb: String(awb), courier: p.courier_name ? String(p.courier_name) : null, labelUrl: p.label_url ? String(p.label_url) : null };
  throw new CarrierRejected("VELOCITY_AWB_REJECTED", String(r?.message ?? r?.error ?? JSON.stringify(r?.errors ?? r)).slice(0, 300), false);
}

/** Velocity shipment_status → canonical. Unknown values stay UNMAPPED. */
const STATUS: Record<string, CanonicalStatus> = {
  pending: "BOOKED", processing: "BOOKED", ready_for_pickup: "BOOKED", pickup_scheduled: "BOOKED", not_picked: "BOOKED",
  in_transit: "IN_TRANSIT", out_for_delivery: "OUT_FOR_DELIVERY", delivered: "DELIVERED",
  ndr_raised: "NDR", need_attention: "NDR", reattempt_delivery: "NDR",
  cancelled: "CANCELLED", rejected: "CANCELLED", lost: "LOST",
  rto_initiated: "RTO_INITIATED", rto_in_transit: "RTO_IN_TRANSIT", rto_need_attention: "RTO_IN_TRANSIT", rto_delivered: "RTO_DELIVERED", rto_lost: "LOST",
};
export const mapVelocityStatus = (s: string | null | undefined): CanonicalStatus => STATUS[(s ?? "").toLowerCase().trim()] ?? "UNMAPPED";

const ACT: [RegExp, CanonicalStatus][] = [
  [/^delivered$/i, "DELIVERED"], [/out for delivery/i, "OUT_FOR_DELIVERY"], [/picked up|in transit|received|dispatched|departed|arrived/i, "IN_TRANSIT"],
  [/out for pickup|pickup scheduled|manifest/i, "BOOKED"], [/undelivered|ndr|not delivered|consignee (not available|unavailable)|refused/i, "NDR"],
  [/rto delivered|returned to origin/i, "RTO_DELIVERED"], [/rto/i, "RTO_IN_TRANSIT"],
];
const mapActivity = (a: string): CanonicalStatus => ACT.find(([re]) => re.test(a))?.[1] ?? "UNMAPPED";

function parseVelocityDate(s: string | undefined): Date | null {
  if (!s) return null;
  const hasZone = /[zZ]|[+-]\d\d:?\d\d$/.test(s);
  const d = new Date(hasZone ? s : `${s.trim().replace(" ", "T")}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

type TD = { tracking_data?: { shipment_status?: string; shipment_track_activities?: { date?: string; activity?: string; location?: string }[]; label_url?: string | null; track_url?: string | null } };

export function parseVelocityTracking(raw: unknown, carrier: string, receivedAt: Date): { awb: string; status: CanonicalStatus; providerStatus: string | null; labelUrl: string | null; trackUrl: string | null; events: TrackingEvent[] }[] {
  const res = (raw as { result?: Record<string, TD> } | null)?.result;
  if (!res || typeof res !== "object") return [];
  return Object.entries(res).map(([awb, v]) => {
    const td = v?.tracking_data ?? {};
    const events: TrackingEvent[] = (td.shipment_track_activities ?? []).flatMap(a => {
      const at = parseVelocityDate(a.date); if (!at || !a.activity) return [];
      return [{ carrier, awb, providerEventId: null, providerStatus: a.activity, canonical: mapActivity(a.activity), occurredAt: at, sourceTz: "Asia/Kolkata", location: a.location ?? null, receivedAt }];
    }).sort((x, y) => x.occurredAt.getTime() - y.occurredAt.getTime()); // docs say chronological, sample is newest-first
    return { awb, status: mapVelocityStatus(td.shipment_status), providerStatus: td.shipment_status ?? null, labelUrl: td.label_url ?? null, trackUrl: td.track_url ?? null, events };
  });
}

const CAPS: Record<"LIVE_READ" | "LIVE_WRITE", Capability[]> = {
  LIVE_READ: ["track", "serviceability", "reconcileByReference"],
  LIVE_WRITE: ["track", "serviceability", "reconcileByReference", "book"],
};

export class VelocityAdapter implements CarrierAdapter {
  carrier: Carrier;
  mode: IntegrationMode;
  private f: typeof fetch;
  private base: string;
  /** Orders created in step 1 whose AWB step has not completed; lets a retry skip re-creating the order. */
  private pendingShipment = new Map<string, string>();

  constructor(private cfg: VelocityConfig) {
    if (cfg.mode !== "LIVE_READ" && cfg.mode !== "LIVE_WRITE") throw new Error("VelocityAdapter is for LIVE_READ/LIVE_WRITE; use SimulatedCarrier for DEMO");
    if (!cfg.apiKey || !cfg.warehouseId) throw new Error("Velocity API key and warehouse id are required");
    this.mode = cfg.mode; this.carrier = cfg.physicalCarrier ?? "BLUEDART";
    this.f = cfg.fetchImpl ?? fetch; this.base = cfg.baseUrl ?? VELOCITY_BASE;
  }
  supports(c: Capability) { return CAPS[this.mode as "LIVE_READ" | "LIVE_WRITE"].includes(c); }

  private async post(path: string, body: unknown): Promise<unknown> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.cfg.timeoutMs ?? 30000);
    let res: Response;
    try {
      res = await this.f(`${this.base}${path}`, { method: "POST", signal: ctl.signal, body: JSON.stringify(body),
        headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${this.cfg.apiKey}` } });
    } catch { throw new CarrierTimeout(); } finally { clearTimeout(timer); }
    const text = await res.text();
    let parsed: unknown; try { parsed = JSON.parse(text); } catch { parsed = { error: text.slice(0, 300) }; }
    if (res.status === 401 || res.status === 403) throw new CarrierRejected("VELOCITY_AUTH", `HTTP ${res.status} — check API key / expiry`, false);
    if (res.status === 429 || res.status >= 500) throw new CarrierTimeout();
    if (res.status === 400 || res.status === 422) {
      const msg = JSON.stringify(parsed).slice(0, 300);
      if (/already exist|duplicate/i.test(msg)) throw new CarrierTimeout(); // probably created earlier → reconcile
      throw new CarrierRejected(`VELOCITY_${res.status}`, msg, false);
    }
    if (!res.ok) throw new CarrierRejected(`VELOCITY_HTTP_${res.status}`, JSON.stringify(parsed).slice(0, 300), false);
    return parsed;
  }

  async serviceability(fromPin: string, toPin: string, payment: "PREPAID" | "COD"): Promise<{ carrierId: string; carrierName: string }[]> {
    const raw = await this.post("/custom/api/v1/serviceability", { from: fromPin, to: toPin, payment_mode: payment === "COD" ? "cod" : "prepaid", shipment_type: "forward" });
    const list = (raw as { result?: { serviceability_results?: { carrier_id?: string; carrier_name?: string }[] } })?.result?.serviceability_results ?? [];
    return list.filter(x => x.carrier_id).map(x => ({ carrierId: String(x.carrier_id), carrierName: String(x.carrier_name ?? "") }));
  }

  async book(s: ShipmentSnapshot): Promise<BookResult> {
    if (!this.supports("book")) throw new NotSupported("book", "MODE_DISABLED");
    const carrierId = this.cfg.carrierIdByService[s.serviceId];
    if (!carrierId) throw new CarrierRejected("VELOCITY_CARRIER_UNMAPPED", `No Velocity carrier_id mapped for service ${s.serviceId}`, false);
    let shipmentId = this.pendingShipment.get(s.businessRef);
    if (!shipmentId) {
      const created = parseCreateOrder(await this.post("/custom/api/v1/forward-order", buildVelocityOrder(s, this.cfg, this.cfg.orderMeta(s))));
      shipmentId = created.shipmentId;
      this.pendingShipment.set(s.businessRef, shipmentId);
    }
    const raw = await this.post("/custom/api/v1/forward-order-shipment", { shipment_id: shipmentId, carrier_id: carrierId });
    const a = parseAssign(raw);
    this.pendingShipment.delete(s.businessRef);
    return { awb: a.awb, providerRef: shipmentId, raw, async: false };
  }

  /** Exact order_display_id match with a non-empty tracking number — otherwise "not found". */
  async reconcileByReference(businessRef: string): Promise<ReconcileResult> {
    const raw = await this.post("/custom/api/v1/shipments", { order_display_id: [businessRef], per_page: 20, page: 1 });
    const data = (raw as { data?: { id?: string; attributes?: { tracking_number?: string | null; order?: { display_id?: string } } }[] })?.data ?? [];
    const hit = data.find(d => d.attributes?.order?.display_id === businessRef && d.attributes?.tracking_number);
    return hit ? { found: true, awb: String(hit.attributes!.tracking_number), providerRef: String(hit.id ?? ""), raw } : { found: false };
  }

  async track(awbs: string[]) {
    const out: ReturnType<typeof parseVelocityTracking> = [];
    for (let i = 0; i < awbs.length; i += 50)
      out.push(...parseVelocityTracking(await this.post("/custom/api/v1/order-tracking", { awbs: awbs.slice(i, i + 50) }), this.carrier, new Date()));
    return out;
  }
}

/** Env wiring. Inert (null) unless key + warehouse + carrier map + an explicit switch are all present. orderMeta must be supplied by the app. */
export function velocityFromEnv(env: Record<string, string | undefined>, orderMeta: VelocityConfig["orderMeta"]): VelocityAdapter | null {
  const apiKey = env.VELOCITY_API_KEY, warehouseId = env.VELOCITY_WAREHOUSE_ID, pickupLocation = env.VELOCITY_PICKUP_LOCATION;
  const mode = env.VELOCITY_LIVE_WRITE === "true" ? "LIVE_WRITE" : env.VELOCITY_LIVE_READ === "true" ? "LIVE_READ" : null;
  let carrierIdByService: Record<string, string> = {};
  try { carrierIdByService = JSON.parse(env.VELOCITY_CARRIER_MAP ?? "{}"); } catch { return null; }
  if (!apiKey || !warehouseId || !pickupLocation || !mode) return null;
  return new VelocityAdapter({ mode, apiKey, warehouseId, pickupLocation, carrierIdByService, orderMeta });
}
