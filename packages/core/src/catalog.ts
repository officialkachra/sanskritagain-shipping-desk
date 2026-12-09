import type { Dims } from "./types";

/**
 * Catalog-driven packing + dispatch holds (Dec 2026 packing sheet v4).
 *
 * Products are matched by EXACT Shopify product id (legacyResourceId) — never by title.
 * A product that is not in the catalog makes the whole order UNKNOWN_PRODUCT → hold for review.
 * Single-class orders that match a sheet row get basis "SHEET". Anything combined across classes
 * gets basis "ESTIMATE" (largest box, summed weight) and must be reviewed before booking.
 */

export type ProductClass =
  | "SMALL_MANUSCRIPT"    // single small pandulipi (Hanuman Chalisa single, Bajrang Baan, Durga, Bhaktamar…) → 17x8x5
  | "HC_PACK2"            // Hanuman Chalisa sold as variant "2" (pack of two) in any language → 17x7x7
  | "LARGE_MANUSCRIPT"    // Vishnu Sahasranama (any language), Sundarkand, Lalitha Sahasranama
  | "DESK_CALENDAR"       // Hindi desk calendar (polybag, no box)
  | "WALL_CALENDAR"       // Hindi wall calendar (tube)
  | "CALENDAR_SET"        // desk + wall set product
  | "REGIONAL_CALENDAR"   // Telugu / Kannada calendars — never in regular batches
  | "POSTER_OR_FRAME";    // wall posters and acrylic frames — never in regular batches

export interface CatalogEntry { productId: string; cls: ProductClass; title: string }

const e = (productId: string, cls: ProductClass, title: string): CatalogEntry => ({ productId, cls, title });

/** Seed from the live store (Dec 2026). Extend in Settings; ids are Shopify legacyResourceId strings. */
export const SA_CATALOG: readonly CatalogEntry[] = Object.freeze([
  e("10303987450143", "DESK_CALENDAR", "2027 Dashavatara Hindu Desk Calendar"),
  e("10303961334047", "WALL_CALENDAR", "2027 Dashavatara Hindu Wall Calendar"),
  e("10699702010143", "CALENDAR_SET", "2027 Dashavatara Calendar Set – Desk + Wall"),
  e("10706342674719", "REGIONAL_CALENDAR", "Kannada Wall Calendar"),
  e("10706344837407", "REGIONAL_CALENDAR", "Kannada Desk Calendar"),
  e("10706344542495", "REGIONAL_CALENDAR", "Telugu Wall Calendar"),
  e("10706345034015", "REGIONAL_CALENDAR", "Telugu Desk Calendar"),
  e("10334790058271", "HC_PACK2", "(Kannada) Hanuman Chalisa – Pandulipi"),
  e("10403569238303", "HC_PACK2", "(Telugu) Hanuman Chalisa – Manuscript"),
  e("9531084964127", "HC_PACK2", "Hanuman Chalisa English – Manuscript"),
  e("9114470547743", "HC_PACK2", "Hanuman Chalisa"),
  e("10446339670303", "SMALL_MANUSCRIPT", "Build Your Bundle Hanuman Chalisa (per unit)"),
  e("10404011311391", "SMALL_MANUSCRIPT", "Kannada Bhaktamar Stotra"),
  e("10719101911327", "SMALL_MANUSCRIPT", "(Telugu) Gayatri Chalisa – Pandulipi"),
  e("9255553925407", "SMALL_MANUSCRIPT", "Bajrang Baan – Hindi"),
  e("9519005499679", "SMALL_MANUSCRIPT", "Durga Chalisa – Pandulipi"),
  e("9533282156831", "SMALL_MANUSCRIPT", "Bhaktamar Stotra 48 gatha"),
  e("9534104011039", "SMALL_MANUSCRIPT", "Ganapati Atharvashirsha"),
  e("10213713019167", "SMALL_MANUSCRIPT", "Ram Raksha Stotra"),
  e("10213981061407", "SMALL_MANUSCRIPT", "Kanakadhara Stotra"),
  e("10222941438239", "SMALL_MANUSCRIPT", "Shiva Tandav Stotram"),
  e("10222940717343", "SMALL_MANUSCRIPT", "Rudrashtakam & Shiv Chalisa"),
  e("10459205533983", "SMALL_MANUSCRIPT", "Hanuman Chalisa Gujarati"),
  e("10230921822495", "LARGE_MANUSCRIPT", "Shree Vishnu Sahasranama Pandulipi"),
  e("10521936888095", "LARGE_MANUSCRIPT", "Telugu Vishnu Sahasranama"),
  e("10531227304223", "LARGE_MANUSCRIPT", "Vishnu Sahasranama – Kannada Pandulipi"),
  e("10543728984351", "LARGE_MANUSCRIPT", "Vishnu Sahasranama with Meaning [English]"),
  e("10085388484895", "LARGE_MANUSCRIPT", "Sundarkand Pandulipi"),
  e("10535237714207", "LARGE_MANUSCRIPT", "Sri Lalitha Sahasranama"),
  e("8873336996127", "POSTER_OR_FRAME", "Hanuman Chalisa Wall Poster"),
  e("8873338241311", "POSTER_OR_FRAME", "Gayatri Mantra Poster"),
  e("8873334866207", "POSTER_OR_FRAME", "Gayatri Mantra Poster"),
  e("8873336504607", "POSTER_OR_FRAME", "Who is Healthy? Ayurveda Poster"),
  e("8906775593247", "POSTER_OR_FRAME", "Shri Ram Lalla Prana Pratishtha Acrylic Wall Frame"),
  e("8873325560095", "POSTER_OR_FRAME", "Hanuman Chalisa Acrylic Wall Frame"),
  e("8873332080927", "POSTER_OR_FRAME", "Gayatri Mantra Acrylic Wall Frame"),
]);

export interface CatalogLine { productId: string | null; variantTitle: string | null; qty: number }

export type HoldReason =
  | "UNKNOWN_PRODUCT"     // product not in catalog, or a custom line with no product
  | "REGIONAL_CALENDAR"
  | "POSTER_OR_FRAME"
  | "BULK_PACK";          // "Pack of 10/50…" — B2B-sized, ship manually

export interface HoldPolicy {
  holdRegionalCalendars: boolean;
  holdPostersAndFrames: boolean;
  /** Variant "Pack of N" with N >= this value is held. */
  bulkPackMin: number;
}
export const DEFAULT_HOLD_POLICY: Readonly<HoldPolicy> = Object.freeze({ holdRegionalCalendars: true, holdPostersAndFrames: true, bulkPackMin: 10 });

/** "Pack of 2 (@ ₹324.50 each…)" → 2. Anything else → 1. */
export function packSize(variantTitle: string | null): number {
  const m = variantTitle?.match(/pack of\s*(\d+)/i);
  return m ? Number(m[1]) : 1;
}

/** A whole order is held if ANY line trips a rule (mixed orders are not split). */
export function evaluateHolds(lines: CatalogLine[], catalog: readonly CatalogEntry[] = SA_CATALOG, policy: HoldPolicy = DEFAULT_HOLD_POLICY): HoldReason[] {
  const byId = new Map(catalog.map(c => [c.productId, c]));
  const reasons = new Set<HoldReason>();
  for (const l of lines) {
    const entry = l.productId ? byId.get(l.productId) : undefined;
    if (!entry) { reasons.add("UNKNOWN_PRODUCT"); continue; }
    if (entry.cls === "REGIONAL_CALENDAR" && policy.holdRegionalCalendars) reasons.add("REGIONAL_CALENDAR");
    if (entry.cls === "POSTER_OR_FRAME" && policy.holdPostersAndFrames) reasons.add("POSTER_OR_FRAME");
    if (packSize(l.variantTitle) >= policy.bulkPackMin) reasons.add("BULK_PACK");
  }
  return [...reasons];
}

export interface PackageEstimate {
  ok: true; box: Dims; weightG: number;
  basis: "SHEET" | "ESTIMATE"; // ESTIMATE = mixed classes or outside sheet rows → review before booking
  units: Record<"small" | "hcPack2" | "large" | "desk" | "wall", number>;
}
export type PackageResult = PackageEstimate | { ok: false; reason: "UNKNOWN_PRODUCT" | "UNPACKABLE_CLASS" | "EMPTY" };

const D = (lengthCm: number, breadthCm: number, heightCm: number): Dims => ({ lengthCm, breadthCm, heightCm });
const vol = (d: Dims) => d.lengthCm * d.breadthCm * d.heightCm;

/** Weights (g) and boxes from packing sheet v4 + owner guidance of 8 Dec 2026. */
export const PACKING_V4 = Object.freeze({
  smallUnitG: 200, hcPack2G: 200, largeUnitG: 550,
  deskFirstG: 300, deskExtraG: 200, wallUnitG: 300,
  box: {
    small1: D(17, 8, 5), hcPack2: D(17, 7, 7), small2: D(18, 12, 7), smallMany: D(22, 12, 7),
    large1: D(23, 10, 7), large2: D(26, 13, 10), large3: D(25, 20, 10), largeMany: D(30, 26, 16),
    desk1: D(25, 18, 3), desk2: D(25, 18, 5), deskMany: D(25, 18, 8),
    wall1: D(36, 7, 7), wallMany: D(36, 10, 10), deskWall1: D(36, 10, 8), deskWallMany: D(36, 12, 10),
  },
});

export function estimatePackage(lines: CatalogLine[], catalog: readonly CatalogEntry[] = SA_CATALOG): PackageResult {
  if (lines.length === 0) return { ok: false, reason: "EMPTY" };
  const byId = new Map(catalog.map(c => [c.productId, c]));
  const u = { small: 0, hcPack2: 0, large: 0, desk: 0, wall: 0 };
  for (const l of lines) {
    const entry = l.productId ? byId.get(l.productId) : undefined;
    if (!entry) return { ok: false, reason: "UNKNOWN_PRODUCT" };
    const n = l.qty * packSize(l.variantTitle);
    switch (entry.cls) {
      case "SMALL_MANUSCRIPT": u.small += n; break;
      case "HC_PACK2": u.hcPack2 += n; break;
      case "LARGE_MANUSCRIPT": u.large += n; break;
      case "DESK_CALENDAR": u.desk += n; break;
      case "WALL_CALENDAR": u.wall += n; break;
      case "CALENDAR_SET": u.desk += n; u.wall += n; break;
      default: return { ok: false, reason: "UNPACKABLE_CLASS" };
    }
  }
  const P = PACKING_V4, B = P.box;
  const smallUnits = u.small + u.hcPack2;
  const weightG = u.small * P.smallUnitG + u.hcPack2 * P.hcPack2G + u.large * P.largeUnitG
    + (u.desk ? P.deskFirstG + (u.desk - 1) * P.deskExtraG : 0) + u.wall * P.wallUnitG;

  const boxes: Dims[] = [];
  if (smallUnits) boxes.push(smallUnits === 1 ? (u.small === 1 ? B.small1 : B.hcPack2) : smallUnits === 2 ? B.small2 : B.smallMany);
  if (u.large) boxes.push(u.large === 1 ? B.large1 : u.large === 2 ? B.large2 : u.large === 3 ? B.large3 : B.largeMany);
  if (u.desk && u.wall) boxes.push(u.wall === 1 ? B.deskWall1 : B.deskWallMany);
  else if (u.wall) boxes.push(u.wall === 1 ? B.wall1 : B.wallMany);
  else if (u.desk) boxes.push(u.desk === 1 ? B.desk1 : u.desk === 2 ? B.desk2 : B.deskMany);
  const box = boxes.reduce((a, b) => (vol(b) > vol(a) ? b : a));

  const groups = [smallUnits, u.large, u.desk || u.wall].filter(Boolean).length;
  const sheetExact = groups === 1 && !(u.desk && u.wall) &&
    (smallUnits === 1 || (u.large >= 1 && u.large <= 2 && !smallUnits) || (u.wall === 1 && !u.desk) || (u.desk >= 1 && u.desk <= 2 && !u.wall));
  return { ok: true, box, weightG, basis: sheetExact ? "SHEET" : "ESTIMATE", units: u };
}

/** Minimal Shopify view needed for the double-ship guard. */
export interface FulfillmentView {
  name: string; cancelledAt: string | null;
  displayFulfillmentStatus: string | null; // UNFULFILLED, FULFILLED, PARTIALLY_FULFILLED, ON_HOLD…
  trackingNumbers: string[];               // from every existing fulfillment
}
export type ShipGuard = { ok: true } | { ok: false; reason: "CANCELLED" | "ALREADY_FULFILLED" | "HAS_TRACKING" | "STATUS_NOT_UNFULFILLED"; detail: string };

/** Re-checked against LIVE Shopify state immediately before booking — the CSV/pending list is never trusted alone. */
export function guardAgainstDoubleShip(o: FulfillmentView): ShipGuard {
  if (o.cancelledAt) return { ok: false, reason: "CANCELLED", detail: `${o.name} cancelled at ${o.cancelledAt}` };
  if (o.trackingNumbers.length) return { ok: false, reason: "HAS_TRACKING", detail: `${o.name} already has tracking ${o.trackingNumbers.join(", ")}` };
  const s = (o.displayFulfillmentStatus ?? "").toUpperCase();
  if (s === "FULFILLED" || s === "PARTIALLY_FULFILLED") return { ok: false, reason: "ALREADY_FULFILLED", detail: `${o.name} is ${s}` };
  if (s !== "UNFULFILLED") return { ok: false, reason: "STATUS_NOT_UNFULFILLED", detail: `${o.name} status ${s || "unknown"}` };
  return { ok: true };
}
