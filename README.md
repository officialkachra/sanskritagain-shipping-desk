# SanskritAgain Shipping Desk — Phase 1, slice 1 (core engine)

DEMO mode only. No ClickPost dependency. No carrier is contacted; live adapters are inert until contracts are verified.

## Run
    npm install
    npm test            # 39 tests
    npm run typecheck
    npm run demo        # synthetic orders → allocation trace → simulated booking

## Built in this slice (tested)
- Allocation engine: ordered policies, eligibility with explained exclusions, scoped/expiring blacklist, missing/expired quote handling, Express/unknown intent → review, rerun diff
- Seed rules: Prepaid Forward BD Surface > ATS > Delhivery > BD Air (ACTIVE); COD ATS/Delhivery/BD Surface COD (DRAFT_UNVERIFIED); no Express policy
- Packing: 7 box types + unchanged legacy 20x10x10; 26 owner reference rows INACTIVE/UNCONFIRMED; exact-variant bundle rule matcher
- Billable weight per service contract (unknown divisor/slab → unknown, never guessed or clamped)
- Approval hashing, stale-change invalidation, packer denial, exact batch scope
- Booking ledger: double-click safety, timeout = UNKNOWN, reconcile-before-retry, manual reconciliation when no lookup
- Tracking merge (dedupe, time-ordered, corrective scans flagged, terminal polling stop); closedRTO/median/p90 cohorts
- Prisma schema for all 39 entities (validated offline with Prisma 6 engine; not migrated against a live DB here)

## Not built yet (see docs/parity-register.csv)
Next.js UI, auth, Postgres ledger + pg-boss worker, Shopify sync/webhooks, label/manifest/NDR/returns screens, exports, real carrier adapters.

## Web demo (apps/web)
Next.js App Router, DEMO mode, synthetic orders. Requires two server env vars (never commit them):
`SESSION_SECRET` (32+ random chars) and `DEMO_LOGIN_PASSWORD`. Without them, login stays switched off.

    npm install
    SESSION_SECRET=... DEMO_LOGIN_PASSWORD=... npm run dev

Demo state is in memory and resets when the server restarts. Postgres ledger + worker come next.

## Iteration 2 (ClickPost-style ops workspace, DEMO)
New: sidebar shell, Dispatch stage tabs/filters/bulk/export, order detail tabs, Tracking, NDR desk, Manifest/handover,
Rules cards + simulation, Reports (imported vs synthetic), Settings (config presence only). Core: 560064 BD-Surface-only
rule (both payments), Express NEEDS_POLICY_REVIEW gate, CSV importer + reconciliation, Shopify webhook HMAC + order mapping
(never books), server-side permissions, NDR action gates, manifest batching.

    npm test                                   # 65 unit tests
    npm run import:csv -- --profile clickpost --file /path/export.csv   # local reconciliation; persists nothing
    python3 tests/e2e/e2e2.py                  # browser flows (needs app running on :3100 with DEMO_LOGIN_PASSWORD=localtestpw)

Not done: Postgres persistence + durable worker, real Shopify sync, Blue Dart live adapter (contract needed),
rule editor/drag reorder, import upload UI. Live writes are off everywhere.

## Catalog, holds & packing v4 (`packages/core/src/catalog.ts`)
- Products matched by exact Shopify product id (`SA_CATALOG`), never by title. Unknown product → `UNKNOWN_PRODUCT` hold.
- `evaluateHolds()`: whole order held for Telugu/Kannada calendars, posters/acrylic frames, and "Pack of 10+" bulk variants (policy-configurable).
- `estimatePackage()`: packing sheet v4 — single small manuscript 17x8x5 / 200 g, Hanuman Chalisa "2" 17x7x7, desk calendar 300 g (2 = 500 g), wall tube 36x7x7 / 300 g, large manuscripts 23x10x7 / 550 g. Mixed classes → largest box + summed weight with basis `ESTIMATE` (review before booking).
- `guardAgainstDoubleShip()`: blocks cancelled, fulfilled/partially fulfilled, or any order that already has a tracking number — run against live Shopify state right before booking.

## Delhivery B2C adapter (`packages/core/src/adapters/delhivery.ts`)
- Request contract from the Delhivery One developer portal (create `/api/cmu/create.json`, track `/api/v1/packages/json/`, label `/api/p/packing_slip`).
- Inert unless `DELHIVERY_API_TOKEN`, `DELHIVERY_PICKUP_LOCATION` and `DELHIVERY_LIVE_READ` / `DELHIVERY_LIVE_WRITE` are set; `DELHIVERY_ENV=production` switches host.
- Order id sent = `businessRef`; network errors, 5xx/429 and "duplicate order" become UNKNOWN_OUTCOME so the ledger reconciles by reference before any retry.
- Status map: UD Manifested/Not Picked → BOOKED, UD In Transit/Pending → IN_TRANSIT (NDR when the instruction says so), UD Dispatched → OUT_FOR_DELIVERY, DL Delivered → DELIVERED, RT → RTO_IN_TRANSIT, DL RTO → RTO_DELIVERED, CN → CANCELLED, rest UNMAPPED.
- Rollout: staging token → LIVE_READ on production (track/label a few real AWBs, check response shapes) → LIVE_WRITE.

## Velocity adapter (`packages/core/src/adapters/velocity.ts`) — Blue Dart via Velocity
- Two-step booking: `forward-order` (creates shipment) → `forward-order-shipment` with the mapped `carrier_id` (AWB + label URL). If the AWB step fails, a retry reuses the created shipment instead of creating a second order (in-process only).
- `VELOCITY_CARRIER_MAP` maps our service ids to Velocity carrier ids; an unmapped service is refused before any call.
- Tracking uses `shipment_status` (authoritative) + activities; reconcile needs an exact `order_display_id` with a tracking number.
- Weight is sent in kg (doc sample 0.50) — **verify on the live account first**.

## Shopify sync (`packages/core/src/shopify-sync.ts`)
- `ShopifyClient.unfulfilledOrders(from, to)`: paginated read of open, unfulfilled orders (fields validated against the live Admin schema on 9 Dec 2026).
- `toDispatchCandidate()` → READY / REVIEW (packing estimate) / HOLD (catalog rule) / BLOCKED (already shipped, cancelled, bad pincode/phone). COD amount = Shopify outstanding amount.
- `fulfillWithTracking()`: re-reads the order, runs the double-ship guard, then `fulfillmentCreate` on open fulfillment orders with our AWB + `TRACKING_PAGE_BASE?awb=` link. Off unless `SHOPIFY_WRITEBACK=true`.

## Live screens
- **`/ship` — Bulk ship (live), admin only.** Pick IST dates → unfulfilled Shopify orders grouped READY / REVIEW / HOLD / BLOCKED with the reason, box and weight. Choose courier (Delhivery direct, Blue Dart Surface/Air via Velocity), tick confirmation, book. Every order is re-read from Shopify right before booking; results show AWB, Shopify fulfillment status and Delhivery 4×6 label links.
- **`/track?awb=` — public customer tracking page.** No login (only this exact path is public). Delhivery first, then Velocity; 5-minute cache; NDR/RTO notes point customers to WhatsApp. Set `TRACKING_PAGE_BASE` to this URL so Shopify fulfillments (and the Meta WhatsApp message) link here.
- Live booking needs Postgres (`DATABASE_URL`): `PgLedger` claims each order with one atomic `INSERT … ON CONFLICT` on `Shipment.businessRef`, so a double click, a restart or two servers can never book twice. Run `docker compose up -d db` then `npm run prisma:migrate` once. An IN_FLIGHT claim older than 15 minutes (crash mid-call) is reconciled with the courier before any retry. `ALLOW_MEMORY_LEDGER=true` is for a single local test server only.

## Database (Supabase "shipping-desk", Mumbai)
- Booking ledger tables (`Shipment`, `BookingAttempt`, enum `BookingState`) are already applied — see `prisma/migrations/20261209050000_booking_ledger`. RLS is on with no policies (public REST cannot read them; the server connects as the DB owner).
- First time Prisma touches this database run: `npx prisma migrate resolve --applied 20261209050000_booking_ledger --schema prisma/schema.prisma`, then `npm run prisma:migrate` for any later tables.
- Use the Supabase **pooler** connection string (Project → Connect) as `DATABASE_URL` on Vercel.
