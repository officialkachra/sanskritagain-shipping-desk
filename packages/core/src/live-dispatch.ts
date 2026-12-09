import { snapshotHash, type Approval, type ShipmentSnapshot } from "./approval";
import { bookShipment, type BookingLedger } from "./booking";
import type { CarrierAdapter } from "./adapters/types";
import { fulfillmentView, toDispatchCandidate, trackingUrlFor, type DispatchCandidate, type ShopifyClient } from "./shopify-sync";
import { guardAgainstDoubleShip } from "./catalog";

/**
 * Owner-triggered bulk dispatch: fresh Shopify re-check → book → Shopify fulfillment with our tracking link.
 * The click by the OWNER on an explicit list is the approval (one batch approval per run, exact refs + hashes).
 * No rate quote is fetched yet: snapshots carry quote source "UNQUOTED_OWNER_BULK" and amount 0 — this is NOT a price.
 */

export interface LiveService { serviceId: string; carrierLabel: string }   // e.g. { serviceId: "delhivery", carrierLabel: "Delhivery" }

export interface BulkItemResult {
  order: string; ok: boolean;
  stage: "SKIPPED" | "BOOKING" | "BOOKED" | "FULFILLED";
  awb?: string; reused?: boolean; message: string;
}

export function snapshotFor(c: DispatchCandidate, svc: LiveService, pickupWarehouseId: string, now: Date): ShipmentSnapshot | null {
  if (!c.destination || !c.packing.ok) return null;
  const p = c.packing;
  return {
    businessRef: c.name,                       // Shopify order name, e.g. "SA68538" — shows as Order ID on the courier panel
    lines: c.items.map(i => ({ variantId: i.sku || i.name, qty: i.units })),
    destination: c.destination,
    pickupWarehouseId,
    payment: c.payment, codAmountPaise: c.codAmountPaise,
    packedWeightG: p.weightG,
    box: { ...p.box, code: `${p.box.lengthCm}x${p.box.breadthCm}x${p.box.heightCm}_cm` },
    serviceId: svc.serviceId,
    quote: { amountPaise: 0, expiresAt: new Date(now.getTime() + 3600e3).toISOString(), source: "UNQUOTED_OWNER_BULK" },
  };
}

export async function bulkDispatch(args: {
  orderGids: string[];                       // exactly what the owner selected
  includeReview: boolean;                    // allow packing ESTIMATE orders
  shopify: ShopifyClient; adapter: CarrierAdapter; ledger: BookingLedger;
  service: LiveService; pickupWarehouseId: string; trackingBase: string; notifyCustomer: boolean;
  owner: string; now: Date; liveWriteEnabled: boolean;
  /** Called with the fresh candidate right before booking (e.g. to hand line items to an adapter that needs them). */
  beforeBook?: (c: DispatchCandidate) => void;
}): Promise<BulkItemResult[]> {
  const out: BulkItemResult[] = [];
  const batchId = `bulk-${args.now.toISOString()}`;
  for (const gid of args.orderGids) {
    const fresh = await args.shopify.orderById(gid).catch(() => null);   // never trust the list the page was rendered from
    if (!fresh) { out.push({ order: gid, ok: false, stage: "SKIPPED", message: "Could not re-read order from Shopify" }); continue; }
    const guard = guardAgainstDoubleShip(fulfillmentView(fresh));
    if (!guard.ok) { out.push({ order: fresh.name, ok: false, stage: "SKIPPED", message: guard.detail }); continue; }
    const c = toDispatchCandidate(fresh);
    const allowed = c.status === "READY" || (c.status === "REVIEW" && args.includeReview && c.packing.ok);
    if (!allowed) {
      const why = c.status === "HOLD" ? `Hold: ${c.holds.join(", ")}` : c.status === "BLOCKED" ? c.problems.join("; ") || "Blocked" : !c.packing.ok ? `Packing: ${c.packing.reason}` : "Packing is an estimate (tick 'include REVIEW')";
      out.push({ order: c.name, ok: false, stage: "SKIPPED", message: why }); continue;
    }
    const s = snapshotFor(c, args.service, args.pickupWarehouseId, args.now);
    if (!s) { out.push({ order: c.name, ok: false, stage: "SKIPPED", message: "Missing address or packing" }); continue; }
    args.beforeBook?.(c);
    const approval: Approval = { id: `${batchId}:${s.businessRef}`, businessRef: s.businessRef, snapshotHash: snapshotHash(s), approvedBy: args.owner, role: "OWNER", approvedAt: args.now, batchId };
    const r = await bookShipment({ snapshot: s, approval, adapter: args.adapter, ledger: args.ledger, gates: { liveWriteEnabled: args.liveWriteEnabled }, now: args.now });
    if (r.kind !== "CONFIRMED") {
      out.push({ order: c.name, ok: false, stage: "BOOKING", message: `${r.kind}: ${"reason" in r ? r.reason : r.note}` }); continue;
    }
    const f = await args.shopify.fulfillWithTracking(gid, { awb: r.awb, company: args.service.carrierLabel, url: trackingUrlFor(args.trackingBase, r.awb) }, args.notifyCustomer)
      .catch(e => ({ ok: false as const, reason: (e as Error).message }));
    out.push(f.ok
      ? { order: c.name, ok: true, stage: "FULFILLED", awb: r.awb, reused: r.reused, message: "Booked and fulfilled in Shopify" }
      : { order: c.name, ok: true, stage: "BOOKED", awb: r.awb, reused: r.reused, message: `Booked; Shopify not updated: ${f.reason}` });
  }
  return out;
}
