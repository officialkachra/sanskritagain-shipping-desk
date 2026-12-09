import { describe, expect, it } from "vitest";
import { bookShipment, MemoryLedger, PgLedger, SimulatedCarrier, snapshotHash, STALE_CLAIM_MS, type SqlClient } from "../src";
import { FUTURE, NOW, snap } from "./helpers";

/** Minimal emulation of the exact SQL PgLedger issues (Shipment unique on businessRef). */
function fakeDb(): SqlClient & { ships: Map<string, any>; attempts: any[] } {
  const ships = new Map<string, any>(); const attempts: any[] = [];
  return { ships, attempts, async query(text: string, p: unknown[] = []) {
    await Promise.resolve(); // force async interleaving like a real driver
    if (text.startsWith(`INSERT INTO "Shipment"`)) {
      if (ships.has(p[1] as string)) return { rows: [] };
      const row = { id: p[0], businessRef: p[1], orderId: p[2], serviceId: p[3], snapshotHash: p[4], bookingState: p[5], claimedAt: p[6], awb: null };
      ships.set(p[1] as string, row); return { rows: [row] };
    }
    if (text.startsWith(`SELECT "id","businessRef"`)) { const r = ships.get(p[0] as string); return { rows: r ? [{ ...r }] : [] }; }
    if (text.startsWith(`SELECT "at"`)) return { rows: attempts.filter(a => a.shipmentId === p[0]) };
    if (text.startsWith(`UPDATE "Shipment"`)) {
      const r = ships.get(p[0] as string); if (!r) return { rows: [] };
      Object.assign(r, { serviceId: p[1], snapshotHash: p[2], bookingState: p[3], awb: p[4], claimedAt: p[5] }); return { rows: [{ id: r.id }] };
    }
    if (text.startsWith(`SELECT count(*)`)) return { rows: [{ n: attempts.filter(a => a.shipmentId === p[0]).length }] };
    if (text.startsWith(`INSERT INTO "BookingAttempt"`)) { attempts.push({ id: p[0], shipmentId: p[1], at: p[2], outcome: p[3] }); return { rows: [] }; }
    throw new Error(`unexpected SQL: ${text.slice(0, 40)}`);
  } };
}

const s = snap({ quote: { amountPaise: 1, expiresAt: FUTURE.toISOString(), source: "t" } });
const approval = { id: "a", businessRef: s.businessRef, snapshotHash: snapshotHash(s), approvedBy: "y", role: "OWNER", approvedAt: NOW, batchId: null };
const caps = new Set(["book", "reconcileByReference"] as const);

describe("PgLedger", () => {
  it("concurrent bookings through the DB produce exactly one courier call", async () => {
    const db = fakeDb(); const ledger = new PgLedger(db); const ad = new SimulatedCarrier("DELHIVERY", new Set(caps));
    const [a, b] = await Promise.all([1, 2].map(() => bookShipment({ snapshot: s, approval, adapter: ad, ledger, gates: { liveWriteEnabled: true }, now: NOW })));
    expect(ad.calls).toBe(1);
    expect([a!.kind, b!.kind].sort()).toEqual(["BLOCKED", "CONFIRMED"]);
    expect(db.ships.get(s.businessRef).bookingState).toBe("CONFIRMED");
    expect(db.attempts.map(x => x.outcome)).toEqual(["BOOKED"]);
  });
  it("survives a 'restart': a new ledger instance sees the confirmed booking and reuses it", async () => {
    const db = fakeDb(); const ad = new SimulatedCarrier("DELHIVERY", new Set(caps));
    const r1 = await bookShipment({ snapshot: s, approval, adapter: ad, ledger: new PgLedger(db), gates: { liveWriteEnabled: true }, now: NOW });
    const r2 = await bookShipment({ snapshot: s, approval, adapter: ad, ledger: new PgLedger(db), gates: { liveWriteEnabled: true }, now: NOW });
    expect(r2).toEqual({ kind: "CONFIRMED", awb: (r1 as { awb: string }).awb, reused: true });
    expect(ad.calls).toBe(1);
  });
  it("attempt rows are appended, never rewritten", async () => {
    const db = fakeDb(); const ad = new SimulatedCarrier("DELHIVERY", new Set(caps), "TIMEOUT_BUT_BOOKED"); const ledger = new PgLedger(db);
    await bookShipment({ snapshot: s, approval, adapter: ad, ledger, gates: { liveWriteEnabled: true }, now: NOW });
    await bookShipment({ snapshot: s, approval, adapter: ad, ledger, gates: { liveWriteEnabled: true }, now: NOW });
    expect(db.attempts.map(x => x.outcome)).toEqual(["TIMEOUT", "RECONCILED_FOUND"]);
  });
});

describe("stale IN_FLIGHT recovery", () => {
  it("fresh claim blocks; claim older than 15 min reconciles instead of rebooking", async () => {
    const ledger = new MemoryLedger();
    ledger.claim(s.businessRef, { businessRef: s.businessRef, serviceId: s.serviceId, snapshotHash: snapshotHash(s), state: "IN_FLIGHT", awb: null, attempts: [], claimedAt: NOW });
    const ad = new SimulatedCarrier("DELHIVERY", new Set(caps));
    expect((await bookShipment({ snapshot: s, approval, adapter: ad, ledger, gates: { liveWriteEnabled: true }, now: NOW })).kind).toBe("BLOCKED");
    const later = new Date(NOW.getTime() + STALE_CLAIM_MS + 1000);
    const later_s = { ...s }; // same snapshot, approval still valid (quote expiry is FUTURE)
    const r = await bookShipment({ snapshot: later_s, approval, adapter: ad, ledger, gates: { liveWriteEnabled: true }, now: later });
    expect(r.kind).toBe("CONFIRMED"); // reconcile found nothing → safe to book once
    expect(ledger.get(s.businessRef)!.attempts.map(a => a.outcome)).toEqual(["STALE_IN_FLIGHT", "RECONCILED_NOT_FOUND", "BOOKED"]);
    expect(ad.calls).toBe(1);
  });
});
