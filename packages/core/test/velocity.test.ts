import { describe, expect, it } from "vitest";
import { bookShipment, buildVelocityOrder, CarrierTimeout, mapVelocityStatus, MemoryLedger, parseVelocityTracking, snapshotHash, VelocityAdapter, velocityFromEnv, type VelocityOrderMeta } from "../src";
import { FUTURE, NOW, snap } from "./helpers";

const META: VelocityOrderMeta = { orderDate: new Date("2026-12-08T04:30:00Z"), items: [{ name: "Sundarkand Pandulipi", sku: "SunP-PCK1", units: 1, sellingPriceRupees: 949 }], subTotalRupees: 949 };
const SVC = "bluedart.surface.prepaid";

function fake(handler: (path: string, body: any) => { status: number; body: unknown } | "THROW") {
  const calls: { path: string; body: any; auth: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://shazam.velocity.in", ""); const body = JSON.parse(String(init.body));
    calls.push({ path, body, auth: (init.headers as Record<string, string>).Authorization! });
    const r = handler(path, body); if (r === "THROW") throw new Error("net");
    return { status: r.status, ok: r.status < 300, text: async () => JSON.stringify(r.body) } as Response;
  }) as unknown as typeof fetch;
  return { f, calls };
}
const adapter = (f: typeof fetch, mode: "LIVE_READ" | "LIVE_WRITE" = "LIVE_WRITE") =>
  new VelocityAdapter({ mode, apiKey: "K", warehouseId: "WH1", pickupLocation: "Jaipur", carrierIdByService: { [SVC]: "bd-std-123" }, orderMeta: () => META, fetchImpl: f });

describe("order payload", () => {
  it("maps snapshot to Velocity forward-order fields; weight assumed kg", () => {
    const o = buildVelocityOrder(snap({ payment: "COD", codAmountPaise: 94900 }), { warehouseId: "WH1", pickupLocation: "Jaipur" }, META);
    expect(o).toMatchObject({ order_id: "SA-1001:1", order_date: "2026-12-08 10:00", billing_pincode: "411001", payment_method: "COD", cod_collectible: 949,
      sub_total: 949, length: 22, breadth: 12, height: 7, weight: 0.55, warehouse_id: "WH1", pickup_location: "Jaipur", shipping_is_billing: true });
    expect((o.order_items as any[])[0]).toEqual({ name: "Sundarkand Pandulipi", sku: "SunP-PCK1", units: 1, selling_price: 949 });
  });
});

describe("status mapping", () => {
  it("documented values", () => {
    expect(mapVelocityStatus("ready_for_pickup")).toBe("BOOKED");
    expect(mapVelocityStatus("in_transit")).toBe("IN_TRANSIT");
    expect(mapVelocityStatus("ndr_raised")).toBe("NDR");
    expect(mapVelocityStatus("rto_delivered")).toBe("RTO_DELIVERED");
    expect(mapVelocityStatus("externally_fulfilled")).toBe("UNMAPPED");
  });
  it("tracking: authoritative status + activities sorted oldest-first", () => {
    const raw = { result: { "84161310011340": { tracking_data: { shipment_status: "delivered", label_url: "https://l", track_url: "https://t",
      shipment_track_activities: [{ date: "2026-12-05 18:15:00", activity: "DELIVERED", location: "Pune" }, { date: "2026-12-03 09:00:00", activity: "PICKED UP", location: "Jaipur" }] } } } };
    const [t] = parseVelocityTracking(raw, "BLUEDART", NOW);
    expect(t!.status).toBe("DELIVERED");
    expect(t!.events.map(e => e.canonical)).toEqual(["IN_TRANSIT", "DELIVERED"]);
    expect(t!.trackUrl).toBe("https://t");
  });
});

describe("booking (two steps)", () => {
  it("creates order then assigns mapped Blue Dart carrier, Bearer auth", async () => {
    const { f, calls } = fake(p => p.endsWith("/forward-order") ? { status: 200, body: { status: 1, payload: { shipment_id: "S1" } } }
      : { status: 200, body: { status: 1, payload: { awb_code: "77290000001", courier_name: "Bluedart Standard", label_url: "https://lbl" } } });
    const r = await adapter(f).book(snap());
    expect(r).toMatchObject({ awb: "77290000001", providerRef: "S1" });
    expect(calls.map(c => c.path)).toEqual(["/custom/api/v1/forward-order", "/custom/api/v1/forward-order-shipment"]);
    expect(calls[1]!.body).toEqual({ shipment_id: "S1", carrier_id: "bd-std-123" });
    expect(calls[0]!.auth).toBe("Bearer K");
  });
  it("unmapped service is refused before any call", async () => {
    const { f, calls } = fake(() => ({ status: 200, body: {} }));
    await expect(adapter(f).book(snap({ serviceId: "unknown.svc" }))).rejects.toThrow(/CARRIER_UNMAPPED/);
    expect(calls).toHaveLength(0);
  });
  it("AWB step timeout: retry reuses the created shipment (no second order)", async () => {
    let assign = 0;
    const { f, calls } = fake(p => {
      if (p.endsWith("/forward-order")) return { status: 200, body: { status: 1, payload: { shipment_id: "S7" } } };
      if (p.endsWith("/forward-order-shipment")) return ++assign === 1 ? "THROW" : { status: 200, body: { status: 1, payload: { awb_code: "AWB7" } } };
      return { status: 200, body: { data: [] } }; // reconcile: not found yet
    });
    const a = adapter(f); const ledger = new MemoryLedger();
    const s = snap({ quote: { amountPaise: 6000, expiresAt: FUTURE.toISOString(), source: "demo" } });
    const approval = { id: "a", businessRef: s.businessRef, snapshotHash: snapshotHash(s), approvedBy: "y", role: "OWNER", approvedAt: NOW, batchId: null };
    expect((await bookShipment({ snapshot: s, approval, adapter: a, ledger, gates: { liveWriteEnabled: true }, now: NOW })).kind).toBe("UNKNOWN_OUTCOME");
    expect(await bookShipment({ snapshot: s, approval, adapter: a, ledger, gates: { liveWriteEnabled: true }, now: NOW })).toEqual({ kind: "CONFIRMED", awb: "AWB7", reused: false });
    expect(calls.filter(c => c.path.endsWith("/forward-order"))).toHaveLength(1);
  });
  it("422 duplicate → unknown outcome; 401 → auth error; LIVE_READ never books", async () => {
    await expect(adapter(fake(() => ({ status: 422, body: { message: "Order already exists" } })).f).book(snap())).rejects.toBeInstanceOf(CarrierTimeout);
    await expect(adapter(fake(() => ({ status: 401, body: {} })).f).book(snap())).rejects.toThrow(/VELOCITY_AUTH/);
    await expect(adapter(fake(() => ({ status: 200, body: {} })).f, "LIVE_READ").book(snap())).rejects.toThrow(/MODE_DISABLED/);
  });
});

describe("reconcile + env", () => {
  it("needs exact display id AND a tracking number", async () => {
    const body = { data: [{ id: "u1", attributes: { tracking_number: null, order: { display_id: "SA-1001:1" } } }, { id: "u2", attributes: { tracking_number: "T9", order: { display_id: "SA-1001:10" } } }] };
    expect(await adapter(fake(() => ({ status: 200, body })).f).reconcileByReference("SA-1001:1")).toEqual({ found: false });
  });
  it("inert without switch or with bad carrier map", () => {
    const base = { VELOCITY_API_KEY: "k", VELOCITY_WAREHOUSE_ID: "w", VELOCITY_PICKUP_LOCATION: "p" };
    expect(velocityFromEnv(base, () => META)).toBeNull();
    expect(velocityFromEnv({ ...base, VELOCITY_LIVE_READ: "true", VELOCITY_CARRIER_MAP: "{bad" }, () => META)).toBeNull();
    expect(velocityFromEnv({ ...base, VELOCITY_LIVE_READ: "true" }, () => META)!.mode).toBe("LIVE_READ");
  });
});
