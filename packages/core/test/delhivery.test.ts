import { describe, expect, it } from "vitest";
import { bookShipment, buildCreateBody, CarrierTimeout, DelhiveryAdapter, delhiveryFromEnv, mapDelhiveryStatus, MemoryLedger, parseCreateResponse, parseIst, parseTrackResponse, snapshotHash } from "../src";
import { FUTURE, NOW, snap } from "./helpers";

const decode = (body: string) => JSON.parse(decodeURIComponent(body.replace(/^format=json&data=/, "")));

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown } | "THROW") {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = handler(url, init);
    if (r === "THROW") throw new Error("network down");
    return { status: r.status, ok: r.status >= 200 && r.status < 300, text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)) } as Response;
  }) as unknown as typeof fetch;
  return { f, calls };
}
const cfg = (f: typeof fetch, mode: "LIVE_READ" | "LIVE_WRITE" = "LIVE_WRITE") =>
  new DelhiveryAdapter({ mode, baseUrl: "https://staging-express.delhivery.com", token: "T0K", pickupLocationName: "Shri krishnam", fetchImpl: f });

describe("create payload", () => {
  it("maps snapshot to the portal's field names, grams + cm, URL-encoded", () => {
    const s = snap({ payment: "COD", codAmountPaise: 38900, destination: { name: "A & B #1", line1: "Flat 5; Sector 6", city: "Pune", state: "MH", pincode: "411001", phone: "9000000000" } });
    const body = buildCreateBody(s, { pickupLocationName: "Shri krishnam" });
    expect(body.startsWith("format=json&data=")).toBe(true);
    expect(body.includes("&B")).toBe(false); // special chars are encoded
    const d = decode(body);
    expect(d.pickup_location).toEqual({ name: "Shri krishnam" });
    expect(d.shipments[0]).toMatchObject({ name: "A & B #1", add: "Flat 5; Sector 6", pin: "411001", order: "SA-1001:1", payment_mode: "COD", cod_amount: 389, weight: 550, shipment_length: 22, shipment_width: 12, shipment_height: 7, shipping_mode: "Surface" });
  });
  it("prepaid sends Prepaid and zero COD", () => {
    expect(decode(buildCreateBody(snap(), { pickupLocationName: "W" })).shipments[0]).toMatchObject({ payment_mode: "Prepaid", cod_amount: 0 });
  });
});

describe("create response parsing (fail closed)", () => {
  it("one Success package with waybill → AWB", () =>
    expect(parseCreateResponse({ success: true, packages: [{ waybill: "339306100001", refnum: "SA-1001:1", status: "Success", remarks: [] }] })).toEqual({ awb: "339306100001", providerRef: "SA-1001:1" }));
  it("failure carries remarks", () =>
    expect(() => parseCreateResponse({ success: false, packages: [{ status: "Fail", remarks: ["Non serviceable pincode"] }] })).toThrow(/Non serviceable/));
  it("duplicate order → unknown outcome (reconcile), never a blind rebook", () =>
    expect(() => parseCreateResponse({ packages: [{ status: "Fail", remarks: ["Duplicate order id"] }] })).toThrow(CarrierTimeout));
  it("garbage → rejected", () => expect(() => parseCreateResponse("oops")).toThrow(/Unrecognised/));
});

describe("status mapping", () => {
  it("forward lifecycle", () => {
    expect(mapDelhiveryStatus("UD", "Manifested")).toBe("BOOKED");
    expect(mapDelhiveryStatus("UD", "In Transit")).toBe("IN_TRANSIT");
    expect(mapDelhiveryStatus("UD", "Pending", "Shipment Received at Facility")).toBe("IN_TRANSIT");
    expect(mapDelhiveryStatus("UD", "Pending", "Consignee Unavailable")).toBe("NDR");
    expect(mapDelhiveryStatus("UD", "Dispatched")).toBe("OUT_FOR_DELIVERY");
    expect(mapDelhiveryStatus("DL", "Delivered")).toBe("DELIVERED");
  });
  it("return + cancel + unknown", () => {
    expect(mapDelhiveryStatus("RT", "In Transit")).toBe("RTO_IN_TRANSIT");
    expect(mapDelhiveryStatus("DL", "RTO")).toBe("RTO_DELIVERED");
    expect(mapDelhiveryStatus("CN", "Canceled")).toBe("CANCELLED");
    expect(mapDelhiveryStatus("XX", "Weird")).toBe("UNMAPPED");
  });
  it("IST timestamps without offset", () => expect(parseIst("2026-11-30T10:37:00")!.toISOString()).toBe("2026-11-30T05:07:00.000Z"));
});

describe("tracking response", () => {
  it("parses scans and adds current status, keeps location", () => {
    const raw = { ShipmentData: [{ Shipment: { AWB: "33930610212461", ReferenceNo: "SA64142", Status: { Status: "In Transit", StatusType: "UD", StatusDateTime: "2026-11-30T10:37:00", StatusLocation: "Nashik_Lavate_D" },
      Scans: [{ ScanDetail: { Scan: "Manifested", ScanType: "UD", ScanDateTime: "2026-11-26T14:00:00", ScannedLocation: "Jaipur_Kanakpura_C" } },
              { ScanDetail: { Scan: "In Transit", ScanType: "UD", ScanDateTime: "2026-11-30T10:37:00", ScannedLocation: "Nashik_Lavate_D", Instructions: "Shipment Received at Facility" } }] } }] };
    const [t] = parseTrackResponse(raw, NOW);
    expect(t!.awb).toBe("33930610212461"); expect(t!.ref).toBe("SA64142");
    expect(t!.events.map(e => e.canonical)).toEqual(["BOOKED", "IN_TRANSIT"]);
    expect(t!.events[1]!.location).toBe("Nashik_Lavate_D");
  });
  it("unknown shape → empty, not a crash", () => expect(parseTrackResponse({ foo: 1 }, NOW)).toEqual([]));
});

describe("adapter HTTP behaviour", () => {
  it("books with Token auth and form encoding", async () => {
    const { f, calls } = fakeFetch(() => ({ status: 200, body: { packages: [{ waybill: "AWB1", status: "Success" }] } }));
    const r = await cfg(f).book(snap());
    expect(r.awb).toBe("AWB1");
    expect(calls[0]!.url).toBe("https://staging-express.delhivery.com/api/cmu/create.json");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Token T0K");
    expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe("application/x-www-form-urlencoded");
  });
  it("LIVE_READ cannot book", async () => {
    const { f, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    await expect(cfg(f, "LIVE_READ").book(snap())).rejects.toThrow(/MODE_DISABLED/);
    expect(calls).toHaveLength(0);
  });
  it("network error and 5xx → unknown outcome; 401 → auth rejection", async () => {
    await expect(cfg(fakeFetch(() => "THROW").f).book(snap())).rejects.toBeInstanceOf(CarrierTimeout);
    await expect(cfg(fakeFetch(() => ({ status: 502, body: "bad gateway" })).f).book(snap())).rejects.toBeInstanceOf(CarrierTimeout);
    await expect(cfg(fakeFetch(() => ({ status: 401, body: {} })).f).book(snap())).rejects.toThrow(/DELHIVERY_AUTH/);
  });
  it("reconcile only matches the exact reference", async () => {
    const body = { ShipmentData: [{ Shipment: { AWB: "X1", ReferenceNo: "OTHER", Scans: [] } }] };
    expect(await cfg(fakeFetch(() => ({ status: 200, body })).f).reconcileByReference("SA-1001:1")).toEqual({ found: false });
  });
  it("tracks in chunks of 50", async () => {
    const { f, calls } = fakeFetch(() => ({ status: 200, body: { ShipmentData: [] } }));
    await cfg(f, "LIVE_READ").track(Array.from({ length: 120 }, (_, i) => `A${i}`));
    expect(calls).toHaveLength(3);
  });
  it("timeout during booking ends UNKNOWN, then reconcile finds it — no second create call", async () => {
    let creates = 0;
    const { f } = fakeFetch(url => {
      if (url.includes("cmu/create")) { creates++; return "THROW"; }
      return { status: 200, body: { ShipmentData: [{ Shipment: { AWB: "AWB9", ReferenceNo: "SA-1001:1", Scans: [] } }] } };
    });
    const adapter = cfg(f); const ledger = new MemoryLedger(); const s = snap({ quote: { amountPaise: 6000, expiresAt: FUTURE.toISOString(), source: "demo" } });
    const approval = { id: "a1", businessRef: s.businessRef, snapshotHash: snapshotHash(s), approvedBy: "y", role: "OWNER", approvedAt: NOW, batchId: null };
    const first = await bookShipment({ snapshot: s, approval, adapter, ledger, gates: { liveWriteEnabled: true }, now: NOW });
    expect(first.kind).toBe("UNKNOWN_OUTCOME");
    const second = await bookShipment({ snapshot: s, approval, adapter, ledger, gates: { liveWriteEnabled: true }, now: NOW });
    expect(second).toEqual({ kind: "CONFIRMED", awb: "AWB9", reused: true });
    expect(creates).toBe(1);
  });
});

describe("env wiring", () => {
  it("stays inert without an explicit switch", () => {
    expect(delhiveryFromEnv({ DELHIVERY_API_TOKEN: "t", DELHIVERY_PICKUP_LOCATION: "W" })).toBeNull();
    expect(delhiveryFromEnv({ DELHIVERY_API_TOKEN: "t", DELHIVERY_PICKUP_LOCATION: "W", DELHIVERY_LIVE_READ: "true" })!.mode).toBe("LIVE_READ");
  });
});
