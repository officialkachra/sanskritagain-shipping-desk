import type { ShipmentSnapshot } from "../approval";
import type { IntegrationMode } from "../types";
import type { CanonicalStatus, TrackingEvent } from "../tracking";
import { CarrierRejected, CarrierTimeout, NotSupported, type BookResult, type Capability, type CarrierAdapter, type ReconcileResult } from "./types";

/**
 * Delhivery B2C (Express) adapter.
 *
 * Contract source: Delhivery One developer portal, B2C docs, read 9 Dec 2026:
 *  - Shipment Creation  POST {base}/api/cmu/create.json   body "format=json&data=<json>", header "Authorization: Token <token>"
 *                       mandatory: name, order (unique), phone, add, pin, payment_mode ("Prepaid" | "COD"), pickup_location (exact WH name)
 *                       weight in grams; shipment_length/width/height in cm; rate limit 20000 req / 5 min / IP
 *  - Shipment Tracking  GET  {base}/api/v1/packages/json/?waybill=<csv up to 50>&ref_ids=<order ids>
 *  - Shipping Label     GET  {base}/api/p/packing_slip?wbns=<awb>&pdf=true&pdf_size=A4|4R
 *  - Status types       UD (forward), DL (delivered/RTO/DTO), RT (return), PP/PU (reverse), CN (cancelled)
 * Response bodies are NOT shown on the portal pages; parsers below follow the widely used shape and fail closed.
 * Verify one real response per endpoint in LIVE_READ before enabling LIVE_WRITE (see docs/integration-contracts.md).
 */

export const DELHIVERY_BASE = { STAGING: "https://staging-express.delhivery.com", PRODUCTION: "https://track.delhivery.com" } as const;

export interface DelhiveryConfig {
  mode: IntegrationMode;                 // LIVE_READ: track/label/reconcile only. LIVE_WRITE: may book (still gated by bookShipment).
  baseUrl: string;
  token: string;                         // from env/secret manager only; never logged
  pickupLocationName: string;            // exact, case/space-sensitive warehouse name registered with Delhivery
  shippingMode?: "Surface" | "Express";
  /** Optional extra fields (products_desc, total_amount, seller_*…) — kept out of the approval snapshot on purpose. */
  extraFields?: (s: ShipmentSnapshot) => Record<string, string | number | boolean | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const rupees = (paise: number) => Math.round(paise) / 100;

/** Delhivery rejects &, #, %, ;, \ in raw JSON — we always URL-encode the data param. */
export function buildCreateBody(s: ShipmentSnapshot, cfg: Pick<DelhiveryConfig, "pickupLocationName" | "shippingMode" | "extraFields">): string {
  const shipment: Record<string, string | number | boolean | null> = {
    name: s.destination.name,
    add: s.destination.line1,
    pin: s.destination.pincode,
    city: s.destination.city,
    state: s.destination.state,
    country: "India",
    phone: s.destination.phone,
    order: s.businessRef, // unique per shipment; also the key reconcileByReference looks up
    payment_mode: s.payment === "COD" ? "COD" : "Prepaid",
    cod_amount: s.payment === "COD" ? rupees(s.codAmountPaise) : 0,
    weight: s.packedWeightG,
    shipment_length: s.box.lengthCm,
    shipment_width: s.box.breadthCm,
    shipment_height: s.box.heightCm,
    shipping_mode: cfg.shippingMode ?? "Surface",
    waybill: "",
    ...(cfg.extraFields ? cfg.extraFields(s) : {}),
  };
  const data = { shipments: [shipment], pickup_location: { name: cfg.pickupLocationName } };
  return `format=json&data=${encodeURIComponent(JSON.stringify(data))}`;
}

type CreatePkg = { waybill?: string; refnum?: string; status?: string; remarks?: unknown };

/** Fail closed: anything other than one package with status Success and a waybill is a rejection. */
export function parseCreateResponse(raw: unknown): { awb: string; providerRef: string } {
  const r = raw as { success?: boolean; packages?: CreatePkg[]; rmk?: string; error?: string } | null;
  const pkgs = Array.isArray(r?.packages) ? r!.packages! : [];
  const ok = pkgs.find(p => String(p.status ?? "").toLowerCase() === "success" && p.waybill);
  if (ok && pkgs.length === 1) return { awb: String(ok.waybill), providerRef: String(ok.refnum ?? ok.waybill) };
  const remarks = pkgs.flatMap(p => (Array.isArray(p.remarks) ? p.remarks : p.remarks ? [p.remarks] : [])).map(String);
  const msg = [...remarks, r?.rmk, r?.error].filter(Boolean).join("; ") || "Unrecognised create response";
  // Duplicate order id means a previous attempt probably succeeded → treat as UNKNOWN so the ledger reconciles by reference.
  if (/duplicate|already exists/i.test(msg)) throw new CarrierTimeout();
  throw new CarrierRejected("DELHIVERY_REJECTED", msg, false);
}

/** Map Delhivery StatusType + Status → canonical. Unknown combos stay UNMAPPED (never guessed). */
export function mapDelhiveryStatus(statusType: string | null | undefined, status: string | null | undefined, instructions?: string | null): CanonicalStatus {
  const t = (statusType ?? "").toUpperCase().trim();
  const s = (status ?? "").toLowerCase().trim();
  if (t === "DL") return s === "delivered" ? "DELIVERED" : s === "rto" || s === "dto" ? "RTO_DELIVERED" : "UNMAPPED";
  if (t === "CN") return "CANCELLED";
  if (t === "RT") return s === "in transit" || s === "pending" || s === "dispatched" ? "RTO_IN_TRANSIT" : "UNMAPPED";
  if (t === "UD") {
    if (s === "manifested" || s === "not picked") return "BOOKED";
    if (s === "dispatched") return "OUT_FOR_DELIVERY";
    if (s === "in transit" || s === "pending") {
      // A failed attempt is reported as UD/Pending with an NDR instruction (e.g. "Consignee Unavailable").
      return instructions && /unavailable|refused|cancel|incomplete address|not attempted|reschedul/i.test(instructions) ? "NDR" : "IN_TRANSIT";
    }
    return "UNMAPPED";
  }
  if (t === "LT" || s === "lost") return "LOST";
  return "UNMAPPED";
}

type Scan = { ScanDetail?: { Scan?: string; ScanType?: string; ScanDateTime?: string; ScannedLocation?: string; Instructions?: string; StatusCode?: string } };
type Shp = { Shipment?: { AWB?: string; ReferenceNo?: string; Status?: { Status?: string; StatusType?: string; StatusDateTime?: string; StatusLocation?: string; Instructions?: string }; Scans?: Scan[] } };

/** Delhivery timestamps are IST without offset ("2026-11-30T10:37:12.123"). */
export function parseIst(ts: string | undefined): Date | null {
  if (!ts) return null;
  const hasZone = /[zZ]|[+-]\d\d:?\d\d$/.test(ts);
  const d = new Date(hasZone ? ts : `${ts.replace(" ", "T")}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseTrackResponse(raw: unknown, receivedAt: Date): { awb: string; ref: string | null; events: TrackingEvent[] }[] {
  const list = (raw as { ShipmentData?: Shp[] } | null)?.ShipmentData;
  if (!Array.isArray(list)) return [];
  return list.flatMap(item => {
    const sh = item.Shipment; if (!sh?.AWB) return [];
    const awb = String(sh.AWB);
    const events: TrackingEvent[] = [];
    for (const sc of sh.Scans ?? []) {
      const d = sc.ScanDetail; const at = parseIst(d?.ScanDateTime); if (!d || !at) continue;
      events.push({ carrier: "DELHIVERY", awb, providerEventId: d.StatusCode ? `${d.StatusCode}@${d.ScanDateTime}` : null,
        providerStatus: `${d.ScanType ?? "?"}/${d.Scan ?? "?"}${d.Instructions ? ` — ${d.Instructions}` : ""}`,
        canonical: mapDelhiveryStatus(d.ScanType, d.Scan, d.Instructions), occurredAt: at, sourceTz: "Asia/Kolkata",
        location: d.ScannedLocation ?? null, receivedAt });
    }
    const st = sh.Status; const stAt = parseIst(st?.StatusDateTime);
    if (st && stAt && !events.some(e => e.occurredAt.getTime() === stAt.getTime())) {
      events.push({ carrier: "DELHIVERY", awb, providerEventId: null, providerStatus: `${st.StatusType ?? "?"}/${st.Status ?? "?"}`,
        canonical: mapDelhiveryStatus(st.StatusType, st.Status, st.Instructions), occurredAt: stAt, sourceTz: "Asia/Kolkata", location: st.StatusLocation ?? null, receivedAt });
    }
    return [{ awb, ref: sh.ReferenceNo ?? null, events }];
  });
}

const CAPS: Record<"LIVE_READ" | "LIVE_WRITE", Capability[]> = {
  LIVE_READ: ["track", "reconcileByReference", "fetchDocuments"],
  LIVE_WRITE: ["track", "reconcileByReference", "fetchDocuments", "book"],
};

export class DelhiveryAdapter implements CarrierAdapter {
  carrier = "DELHIVERY" as const;
  mode: IntegrationMode;
  private f: typeof fetch;
  constructor(private cfg: DelhiveryConfig) {
    if (cfg.mode !== "LIVE_READ" && cfg.mode !== "LIVE_WRITE") throw new Error("DelhiveryAdapter is for LIVE_READ/LIVE_WRITE; use SimulatedCarrier for DEMO");
    if (!cfg.token || !cfg.pickupLocationName) throw new Error("Delhivery token and pickup location name are required");
    this.mode = cfg.mode;
    this.f = cfg.fetchImpl ?? fetch;
  }
  supports(c: Capability) { return CAPS[this.mode as "LIVE_READ" | "LIVE_WRITE"].includes(c); }

  private async call(path: string, init: RequestInit = {}): Promise<unknown> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.cfg.timeoutMs ?? 30000);
    let res: Response;
    try {
      res = await this.f(`${this.cfg.baseUrl}${path}`, { ...init, signal: ctl.signal,
        headers: { Accept: "application/json", Authorization: `Token ${this.cfg.token}`, ...(init.headers ?? {}) } });
    } catch {
      throw new CarrierTimeout(); // network/abort: outcome unknown
    } finally { clearTimeout(timer); }
    const text = await res.text();
    let body: unknown; try { body = JSON.parse(text); } catch { body = { error: text.slice(0, 300) }; }
    if (res.status === 401 || res.status === 403) throw new CarrierRejected("DELHIVERY_AUTH", `HTTP ${res.status} — check token`, false);
    if (res.status === 429 || res.status >= 500) throw new CarrierTimeout(); // may or may not have been processed
    if (!res.ok) throw new CarrierRejected(`DELHIVERY_HTTP_${res.status}`, JSON.stringify(body).slice(0, 300), false);
    return body;
  }

  async book(s: ShipmentSnapshot): Promise<BookResult> {
    if (!this.supports("book")) throw new NotSupported("book", "MODE_DISABLED");
    const raw = await this.call("/api/cmu/create.json", { method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: buildCreateBody(s, this.cfg) });
    const { awb, providerRef } = parseCreateResponse(raw);
    return { awb, providerRef, raw, async: false };
  }

  async reconcileByReference(businessRef: string): Promise<ReconcileResult> {
    const raw = await this.call(`/api/v1/packages/json/?waybill=&ref_ids=${encodeURIComponent(businessRef)}`);
    const hit = parseTrackResponse(raw, new Date()).find(x => x.ref === businessRef); // exact ref only — fail closed
    return hit ? { found: true, awb: hit.awb, providerRef: hit.awb, raw } : { found: false };
  }

  /** Up to 50 AWBs per call (portal limit). */
  async track(awbs: string[]): Promise<{ awb: string; ref: string | null; events: TrackingEvent[] }[]> {
    const out: { awb: string; ref: string | null; events: TrackingEvent[] }[] = [];
    for (let i = 0; i < awbs.length; i += 50) {
      const chunk = awbs.slice(i, i + 50).map(encodeURIComponent).join(",");
      out.push(...parseTrackResponse(await this.call(`/api/v1/packages/json/?waybill=${chunk}&ref_ids=`), new Date()));
    }
    return out;
  }

  /** Returns Delhivery's hosted PDF link(s) for the label. */
  async labelLinks(awbs: string[], size: "A4" | "4R" = "4R"): Promise<{ awb: string; url: string }[]> {
    const raw = await this.call(`/api/p/packing_slip?wbns=${awbs.map(encodeURIComponent).join(",")}&pdf=true&pdf_size=${size}`);
    const pk = (raw as { packages?: { wbn?: string; pdf_download_link?: string }[] })?.packages ?? [];
    return pk.filter(p => p.wbn && p.pdf_download_link).map(p => ({ awb: String(p.wbn), url: String(p.pdf_download_link) }));
  }
}

/** Build from env. Returns null (adapter stays unverified/inert) unless token + pickup name + an explicit mode switch are set. */
export function delhiveryFromEnv(env: Record<string, string | undefined>): DelhiveryAdapter | null {
  const token = env.DELHIVERY_API_TOKEN, pickup = env.DELHIVERY_PICKUP_LOCATION;
  const mode = env.DELHIVERY_LIVE_WRITE === "true" ? "LIVE_WRITE" : env.DELHIVERY_LIVE_READ === "true" ? "LIVE_READ" : null;
  if (!token || !pickup || !mode) return null;
  const baseUrl = env.DELHIVERY_ENV === "production" ? DELHIVERY_BASE.PRODUCTION : DELHIVERY_BASE.STAGING;
  return new DelhiveryAdapter({ mode, baseUrl, token, pickupLocationName: pickup });
}
