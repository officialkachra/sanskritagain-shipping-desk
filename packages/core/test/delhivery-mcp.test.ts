import { describe, expect, it } from "vitest";
import { delhiveryMcpEnvFrom, handleMcpPost, listTools, secretMatches, type DelhiveryMcpEnv } from "../src";

function fake(handler: (url: string, init: RequestInit) => { status: number; body: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init }); const r = handler(url, init);
    return { status: r.status, ok: r.status < 300, text: async () => JSON.stringify(r.body) } as Response;
  }) as unknown as typeof fetch;
  return { f, calls };
}
const env = (f: typeof fetch, over: Partial<DelhiveryMcpEnv> = {}): DelhiveryMcpEnv =>
  ({ token: "SECRET_TOKEN", baseUrl: "https://track.delhivery.com", pickupLocation: "Shri krishnam", canRead: true, canWrite: false, fetchImpl: f, ...over });
const call = (name: string, args: unknown) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
const text = (r: unknown) => (r as { result: { content: { text: string }[]; isError: boolean } }).result;

describe("delhivery MCP", () => {
  it("initialize + tools/list hides write tools unless LIVE_WRITE", async () => {
    const { f } = fake(() => ({ status: 200, body: {} }));
    const init = await handleMcpPost({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, env(f)) as any;
    expect(init.result.serverInfo.name).toBe("sanskritagain-delhivery");
    const names = listTools(env(f)).map(t => t.name);
    expect(names).toContain("track_shipments"); expect(names).not.toContain("ndr_reattempt");
    const all = listTools(env(f, { canWrite: true }));
    expect(all.find(t => t.name === "ndr_reattempt")!.annotations.destructiveHint).toBe(true);
    expect(await handleMcpPost({ jsonrpc: "2.0", method: "notifications/initialized" }, env(f))).toBeNull();
  });

  it("track summarises status and never leaks the token", async () => {
    const { f, calls } = fake(() => ({ status: 200, body: { ShipmentData: [{ Shipment: { AWB: "33930610225514", ReferenceNo: "SA69212",
      Status: { Status: "In Transit", StatusType: "UD", StatusLocation: "Jaipur_Hub", StatusDateTime: "2026-12-09T10:00:00", Instructions: "Bag received" },
      Scans: [{ ScanDetail: { Scan: "Manifested", ScanDateTime: "2026-12-08", ScannedLocation: "Jaipur" } }] } }] } }));
    const r = text(await handleMcpPost(call("track_shipments", { awbs: ["33930610225514"], order_ids: ["SA69212"] }), env(f)));
    expect(r.isError).toBe(false);
    const rows = JSON.parse(r.content[0].text);
    expect(rows[0]).toMatchObject({ awb: "33930610225514", order: "SA69212", status: "In Transit", location: "Jaipur_Hub" });
    expect(calls[0].url).toContain("waybill=33930610225514&ref_ids=SA69212");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Token SECRET_TOKEN");
    expect(r.content[0].text).not.toContain("SECRET_TOKEN");
  });

  it("write tool refused without LIVE_WRITE; reattempt body when allowed", async () => {
    const { f, calls } = fake(() => ({ status: 200, body: { request_id: "UPL123" } }));
    expect(text(await handleMcpPost(call("ndr_reattempt", { awbs: ["111111111"] }), env(f))).isError).toBe(true);
    expect(calls.length).toBe(0);
    const r = text(await handleMcpPost(call("ndr_reattempt", { awbs: "111111111, 222222222" }), env(f, { canWrite: true })));
    expect(r.isError).toBe(false);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ data: [{ waybill: "111111111", act: "RE-ATTEMPT" }, { waybill: "222222222", act: "RE-ATTEMPT" }] });
  });

  it("validates input and maps auth errors", async () => {
    const { f } = fake(() => ({ status: 401, body: { detail: "bad" } }));
    expect(text(await handleMcpPost(call("check_pincode", { pincode: "12" }), env(f))).content[0].text).toMatch(/6 digits/);
    const r = text(await handleMcpPost(call("check_pincode", { pincode: "302001" }), env(f)));
    expect(r.isError).toBe(true); expect(r.content[0].text).toMatch(/rejected the token/);
    expect(text(await handleMcpPost(call("track_shipments", {}), env(f, { token: undefined }))).content[0].text).toMatch(/not configured/);
  });

  it("create_shipment sends packing-sheet dims and pickup location", async () => {
    const { f, calls } = fake(() => ({ status: 200, body: { success: true, packages: [{ status: "Success", waybill: "339300000001", refnum: "SA1" }] } }));
    const r = text(await handleMcpPost(call("create_shipment", { order_id: "SA1", name: "A", phone: "9876543210", address: "x", pincode: "302001",
      payment: "Prepaid", weight_g: 200, length_cm: 17, breadth_cm: 7, height_cm: 7 }), env(f, { canWrite: true })));
    expect(JSON.parse(r.content[0].text)).toMatchObject({ ok: true, awb: "339300000001" });
    const data = JSON.parse(decodeURIComponent((calls[0].init.body as string).replace(/^format=json&data=/, "")));
    expect(data.pickup_location.name).toBe("Shri krishnam");
    expect(data.shipments[0]).toMatchObject({ weight: 200, shipment_length: 17, shipment_width: 7, shipment_height: 7 });
  });

  it("env + secret helpers", () => {
    const e = delhiveryMcpEnvFrom({ DELHIVERY_API_TOKEN: " t ", DELHIVERY_ENV: "production", DELHIVERY_LIVE_READ: "true" });
    expect(e).toMatchObject({ token: "t", baseUrl: "https://track.delhivery.com", canRead: true, canWrite: false });
    const s = "a".repeat(32);
    expect(secretMatches(s, s)).toBe(true); expect(secretMatches("a", s)).toBe(false);
    expect(secretMatches("short", "short")).toBe(false); expect(secretMatches(undefined, s)).toBe(false);
  });
});
