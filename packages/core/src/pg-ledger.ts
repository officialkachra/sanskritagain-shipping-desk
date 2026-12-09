import { randomUUID } from "node:crypto";
import type { BookingLedger, BookingRecord, BookingState, ClaimResult } from "./booking";

/**
 * Durable booking ledger on the Prisma tables "Shipment" (UNIQUE businessRef) and "BookingAttempt".
 * Works with any client exposing `query(text, params)` → `{ rows }` (node-postgres Pool, pg-lite, etc.).
 *
 * claim(): single atomic `INSERT … ON CONFLICT ("businessRef") DO NOTHING RETURNING` — exactly one caller wins,
 *          across processes and servers. Losers read the existing row.
 * save():  updates the row and appends only attempts not yet stored (attempt rows are never edited).
 * Run `prisma migrate` first so the tables + claimedAt/updatedAt columns exist.
 */
export interface SqlClient { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

type Row = { businessRef: string; serviceId: string; snapshotHash: string; bookingState: BookingState; awb: string | null; claimedAt: Date | string | null; id: string };

export class PgLedger implements BookingLedger {
  constructor(private db: SqlClient) {}

  private async attempts(shipmentId: string) {
    const r = await this.db.query(`SELECT "at", "outcome" FROM "BookingAttempt" WHERE "shipmentId" = $1 ORDER BY "at", "id"`, [shipmentId]);
    return r.rows.map(a => ({ at: new Date(a.at as string), outcome: String(a.outcome) }));
  }
  private async toRecord(row: Row): Promise<BookingRecord> {
    return { businessRef: row.businessRef, serviceId: row.serviceId, snapshotHash: row.snapshotHash, state: row.bookingState, awb: row.awb,
      attempts: await this.attempts(row.id), ...(row.claimedAt ? { claimedAt: new Date(row.claimedAt) } : {}) };
  }

  async claim(ref: string, init: BookingRecord): Promise<ClaimResult> {
    const ins = await this.db.query(
      `INSERT INTO "Shipment" ("id","businessRef","orderId","serviceId","snapshotHash","bookingState","claimedAt","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6::"BookingState",$7,now())
       ON CONFLICT ("businessRef") DO NOTHING
       RETURNING "id","businessRef","serviceId","snapshotHash","bookingState","awb","claimedAt"`,
      [randomUUID(), ref, ref.split(":")[0], init.serviceId, init.snapshotHash, init.state, init.claimedAt ?? new Date()]);
    if (ins.rows[0]) return { claimed: true, record: { ...init, attempts: [] } };
    const existing = await this.get(ref);
    if (!existing) throw new Error(`Ledger conflict on ${ref} but row not readable`);
    return { claimed: false, record: existing };
  }

  async get(ref: string): Promise<BookingRecord | undefined> {
    const r = await this.db.query(`SELECT "id","businessRef","serviceId","snapshotHash","bookingState","awb","claimedAt" FROM "Shipment" WHERE "businessRef" = $1`, [ref]);
    return r.rows[0] ? this.toRecord(r.rows[0] as unknown as Row) : undefined;
  }

  async save(rec: BookingRecord): Promise<void> {
    const r = await this.db.query(
      `UPDATE "Shipment" SET "serviceId"=$2,"snapshotHash"=$3,"bookingState"=$4::"BookingState","awb"=$5,"claimedAt"=$6,"updatedAt"=now()
       WHERE "businessRef"=$1 RETURNING "id"`,
      [rec.businessRef, rec.serviceId, rec.snapshotHash, rec.state, rec.awb, rec.claimedAt ?? null]);
    const id = r.rows[0]?.id as string | undefined;
    if (!id) throw new Error(`Ledger row missing for ${rec.businessRef}`);
    const stored = (await this.db.query(`SELECT count(*)::int AS n FROM "BookingAttempt" WHERE "shipmentId"=$1`, [id])).rows[0]?.n as number ?? 0;
    for (const a of rec.attempts.slice(stored))
      await this.db.query(`INSERT INTO "BookingAttempt" ("id","shipmentId","at","outcome","correlationId") VALUES ($1,$2,$3,$4,$5)`,
        [randomUUID(), id, a.at, a.outcome, rec.businessRef]);
  }
}
