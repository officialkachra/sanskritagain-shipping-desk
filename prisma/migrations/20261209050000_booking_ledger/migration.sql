-- Booking ledger (applied to Supabase project "shipping-desk", Mumbai, on 9 Dec 2026).
CREATE TYPE "BookingState" AS ENUM ('IN_FLIGHT', 'CONFIRMED', 'UNKNOWN_OUTCOME', 'FAILED', 'MANUAL_RECONCILIATION');

CREATE TABLE "Shipment" (
    "id" TEXT NOT NULL,
    "businessRef" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "snapshotHash" TEXT NOT NULL,
    "awb" TEXT,
    "bookingState" "BookingState" NOT NULL,
    "claimedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "isExternalHistorical" BOOLEAN NOT NULL DEFAULT false,
    "parentShipmentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Shipment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Shipment_businessRef_key" ON "Shipment"("businessRef");
CREATE UNIQUE INDEX "Shipment_awb_key" ON "Shipment"("awb");

CREATE TABLE "BookingAttempt" (
    "id" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "outcome" TEXT NOT NULL,
    "providerCode" TEXT,
    "correlationId" TEXT NOT NULL,
    "rawRedacted" JSONB,
    CONSTRAINT "BookingAttempt_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "BookingAttempt_shipmentId_idx" ON "BookingAttempt"("shipmentId");
ALTER TABLE "BookingAttempt" ADD CONSTRAINT "BookingAttempt_shipmentId_fkey" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Server connects as the database owner; block Supabase's public REST/anon access.
ALTER TABLE "Shipment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BookingAttempt" ENABLE ROW LEVEL SECURITY;
