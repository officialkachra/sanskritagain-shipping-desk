import "server-only";
import { bulkDispatch, delhiveryFromEnv, MemoryLedger, PgLedger, shopifyFromEnv, toDispatchCandidate, velocityFromEnv, mergeEvents, currentStatus,
  type BulkItemResult, type CarrierAdapter, type DispatchCandidate, type LiveService, type TrackingEvent, type VelocityOrderMeta,
  type DelhiveryAdapter, type VelocityAdapter, type CanonicalStatus, type BookingLedger, type SqlClient } from "@shipdesk/core";

// Live (non-demo) wiring. Every integration is inert unless its env switches are set — see .env.example.
// Booking ledger: Postgres (DATABASE_URL) is required for live booking — it survives restarts and works across servers.
// The in-memory ledger is only allowed when ALLOW_MEMORY_LEDGER=true (single local test server).
const env = process.env as Record<string, string | undefined>;
const g = globalThis as unknown as { __liveLedger?: MemoryLedger; __velMeta?: Map<string, VelocityOrderMeta>; __pgPool?: SqlClient };

async function ledger(): Promise<BookingLedger> {
  if (env.DATABASE_URL) {
    if (!g.__pgPool) { const { Pool } = await import("pg"); g.__pgPool = new Pool({ connectionString: env.DATABASE_URL, max: 5 }) as unknown as SqlClient; }
    return new PgLedger(g.__pgPool);
  }
  if (env.ALLOW_MEMORY_LEDGER === "true") return (g.__liveLedger ??= new MemoryLedger());
  throw new Error("Set DATABASE_URL (Postgres) before live booking — the booking ledger must survive restarts.");
}
export const ledgerKind = () => (env.DATABASE_URL ? "postgres" : env.ALLOW_MEMORY_LEDGER === "true" ? "memory (test only)" : "missing");
const velMeta = (g.__velMeta ??= new Map<string, VelocityOrderMeta>());

export const shopify = () => shopifyFromEnv(env);
export const delhivery = () => delhiveryFromEnv(env);
export const velocity = () => velocityFromEnv(env, s => {
  const m = velMeta.get(s.businessRef);
  if (!m) throw new Error(`No line items prepared for ${s.businessRef}`);
  return m;
});

export type CourierKey = "DELHIVERY" | "VELOCITY_BD_SURFACE" | "VELOCITY_BD_AIR";
export const COURIERS: { key: CourierKey; label: string; service: LiveService }[] = [
  { key: "DELHIVERY", label: "Delhivery (direct)", service: { serviceId: "delhivery", carrierLabel: "Delhivery" } },
  { key: "VELOCITY_BD_SURFACE", label: "Blue Dart Surface (via Velocity)", service: { serviceId: "bluedart.surface.prepaid", carrierLabel: "Blue Dart" } },
  { key: "VELOCITY_BD_AIR", label: "Blue Dart Air (via Velocity, prepaid only)", service: { serviceId: "bluedart.air.prepaid", carrierLabel: "Blue Dart" } },
];

export function liveStatus() {
  const d = delhivery(), v = velocity(), s = shopify();
  return {
    shopify: s ? (env.SHOPIFY_WRITEBACK === "true" ? "read + writeback" : "read only") : "not configured",
    delhivery: d ? d.mode : "off", velocity: v ? v.mode : "off",
    trackingBase: env.TRACKING_PAGE_BASE ?? "", ledger: ledgerKind(),
  };
}

/** IST calendar days → UTC ISO bounds. */
export function istDayRange(fromDay: string, toDay: string): [string, string] {
  const start = new Date(`${fromDay}T00:00:00+05:30`); const end = new Date(`${toDay}T00:00:00+05:30`); end.setUTCDate(end.getUTCDate() + 1);
  return [start.toISOString(), end.toISOString()];
}

export async function loadCandidates(fromDay: string, toDay: string): Promise<DispatchCandidate[]> {
  const s = shopify(); if (!s) throw new Error("Shopify is not configured (SHOPIFY_SHOP_DOMAIN, SHOPIFY_API_VERSION, and SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET or a legacy SHOPIFY_ADMIN_ACCESS_TOKEN).");
  const [a, b] = istDayRange(fromDay, toDay);
  return (await s.unfulfilledOrders(a, b)).map(o => toDispatchCandidate(o));
}

export async function runBulk(args: { courier: CourierKey; orderGids: string[]; includeReview: boolean; notifyCustomer: boolean; owner: string }): Promise<BulkItemResult[]> {
  const s = shopify(); if (!s) throw new Error("Shopify is not configured.");
  const c = COURIERS.find(x => x.key === args.courier); if (!c) throw new Error("Unknown courier");
  const adapter: CarrierAdapter | null = args.courier === "DELHIVERY" ? delhivery() : velocity();
  if (!adapter) throw new Error(`${c.label} is not switched on (see Settings → Integrations).`);
  if (adapter.mode !== "LIVE_WRITE") throw new Error(`${c.label} is in ${adapter.mode}; booking needs LIVE_WRITE.`);
  if (!env.TRACKING_PAGE_BASE) throw new Error("Set TRACKING_PAGE_BASE so Shopify gets our tracking link.");
  const led = await ledger();
  return bulkDispatch({ orderGids: args.orderGids, includeReview: args.includeReview, shopify: s, adapter, ledger: led, service: c.service,
    pickupWarehouseId: "jaipur", trackingBase: env.TRACKING_PAGE_BASE, notifyCustomer: args.notifyCustomer, owner: args.owner, now: new Date(), liveWriteEnabled: true,
    beforeBook: cand => velMeta.set(cand.name, { orderDate: new Date(cand.createdAt), items: cand.items, subTotalRupees: cand.subTotalRupees }) });
}

export async function labelLinks(awbs: string[]): Promise<{ awb: string; url: string }[]> {
  const d = delhivery() as DelhiveryAdapter | null; if (!d || !awbs.length) return [];
  const out: { awb: string; url: string }[] = [];
  for (let i = 0; i < awbs.length; i += 25) out.push(...(await d.labelLinks(awbs.slice(i, i + 25), "4R").catch(() => [])));
  return out;
}

// ---------- Public tracking (5-minute cache, never throws to the page) ----------
export interface PublicTrack { awb: string; courier: string; status: CanonicalStatus | null; events: TrackingEvent[]; fetchedAt: Date }
const cache = new Map<string, { at: number; v: PublicTrack | null }>();

export async function publicTrack(awbRaw: string): Promise<PublicTrack | null> {
  const awb = awbRaw.replace(/[^0-9A-Za-z]/g, "").slice(0, 30);
  if (!awb) return null;
  const hit = cache.get(awb); if (hit && Date.now() - hit.at < 5 * 60e3) return hit.v;
  let v: PublicTrack | null = null;
  try {
    const d = delhivery();
    if (d) { const [t] = await d.track([awb]); if (t && t.events.length) { const tl = mergeEvents([], t.events).timeline; v = { awb, courier: "Delhivery", status: currentStatus(tl), events: tl, fetchedAt: new Date() }; } }
    if (!v) { const vel = velocity() as VelocityAdapter | null;
      if (vel) { const [t] = await vel.track([awb]); if (t) v = { awb, courier: "Blue Dart", status: t.status, events: t.events, fetchedAt: new Date() }; } }
  } catch { v = null; }
  cache.set(awb, { at: Date.now(), v }); if (cache.size > 5000) cache.delete(cache.keys().next().value!);
  return v;
}
