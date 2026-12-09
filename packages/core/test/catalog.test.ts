import { describe, expect, it } from "vitest";
import { estimatePackage, evaluateHolds, guardAgainstDoubleShip, packSize, SA_CATALOG, type CatalogLine } from "../src";

const DESK = "10303987450143", WALL = "10303961334047", SET = "10699702010143";
const KAN_WALL = "10706342674719", TEL_DESK = "10706345034015", POSTER = "8873336996127";
const KAN_HC = "10334790058271", BYB = "10446339670303", TEL_VS = "10521936888095", KAN_VS = "10531227304223", LALITHA = "10535237714207";
const L = (productId: string | null, qty = 1, variantTitle: string | null = null): CatalogLine => ({ productId, qty, variantTitle });

describe("catalog", () => {
  it("has unique product ids", () => {
    expect(new Set(SA_CATALOG.map(c => c.productId)).size).toBe(SA_CATALOG.length);
  });
  it("parses pack size from variant title", () => {
    expect(packSize("Pack of 2 (@ ₹324.50 each at checkout)")).toBe(2);
    expect(packSize("Pack of 1")).toBe(1);
    expect(packSize("2")).toBe(1);
    expect(packSize(null)).toBe(1);
  });
});

describe("dispatch holds", () => {
  it("plain Hindi calendar order is not held", () => expect(evaluateHolds([L(DESK), L(WALL)])).toEqual([]));
  it("any regional calendar holds the WHOLE order (mixed orders are not split)", () =>
    expect(evaluateHolds([L(DESK), L(KAN_WALL)])).toEqual(["REGIONAL_CALENDAR"]));
  it("posters/frames hold", () => expect(evaluateHolds([L(POSTER), L(WALL)])).toEqual(["POSTER_OR_FRAME"]));
  it("Pack of 10+ is a bulk hold", () => expect(evaluateHolds([L(WALL, 1, "Pack of 10 (@ ₹349 each at checkout)")])).toEqual(["BULK_PACK"]));
  it("custom line without product and unknown product both hold", () => {
    expect(evaluateHolds([L(null)])).toEqual(["UNKNOWN_PRODUCT"]);
    expect(evaluateHolds([L("999")])).toEqual(["UNKNOWN_PRODUCT"]);
  });
  it("collects several reasons", () =>
    expect(evaluateHolds([L(TEL_DESK), L(POSTER)]).sort()).toEqual(["POSTER_OR_FRAME", "REGIONAL_CALENDAR"]));
  it("policy can release regional calendars when explicitly told", () =>
    expect(evaluateHolds([L(KAN_WALL)], SA_CATALOG, { holdRegionalCalendars: false, holdPostersAndFrames: true, bulkPackMin: 10 })).toEqual([]));
});

describe("package estimate (sheet v4)", () => {
  const box = (r: ReturnType<typeof estimatePackage>) => (r.ok ? `${r.box.lengthCm}x${r.box.breadthCm}x${r.box.heightCm}/${r.weightG}/${r.basis}` : r.reason);
  it("single small manuscript → new 17x8x5 box", () => expect(box(estimatePackage([L(BYB)]))).toBe("17x8x5/200/SHEET"));
  it("Hanuman Chalisa variant '2' → 17x7x7", () => expect(box(estimatePackage([L(KAN_HC, 1, "2")]))).toBe("17x7x7/200/SHEET"));
  it("desk calendar 1 → 300 g, 2 → 500 g", () => {
    expect(box(estimatePackage([L(DESK)]))).toBe("25x18x3/300/SHEET");
    expect(box(estimatePackage([L(DESK, 2)]))).toBe("25x18x5/500/SHEET");
  });
  it("wall calendar single → tube", () => expect(box(estimatePackage([L(WALL)]))).toBe("36x7x7/300/SHEET"));
  it("wall Pack of 2 counts as two walls", () => expect(box(estimatePackage([L(WALL, 1, "Pack of 2 (@ ₹324.50 each)")]))).toBe("36x10x10/600/ESTIMATE"));
  it("calendar set = desk + wall", () => expect(box(estimatePackage([L(SET)]))).toBe("36x10x8/600/ESTIMATE"));
  it("one regional VS → 23x10x7 / 550", () => expect(box(estimatePackage([L(TEL_VS)]))).toBe("23x10x7/550/SHEET"));
  it("two large manuscripts → 26x13x10", () => expect(box(estimatePackage([L(LALITHA), L(KAN_VS)]))).toBe("26x13x10/1100/SHEET"));
  it("mixed classes → largest box, summed weight, ESTIMATE", () =>
    expect(box(estimatePackage([L(KAN_VS), L(KAN_HC, 1, "2")]))).toBe("23x10x7/750/ESTIMATE"));
  it("unknown or unpackable products never get a guessed size", () => {
    expect(box(estimatePackage([L("999")]))).toBe("UNKNOWN_PRODUCT");
    expect(box(estimatePackage([L(POSTER)]))).toBe("UNPACKABLE_CLASS");
    expect(box(estimatePackage([]))).toBe("EMPTY");
  });
});

describe("double-ship guard", () => {
  const v = { name: "SA1", cancelledAt: null, displayFulfillmentStatus: "UNFULFILLED", trackingNumbers: [] as string[] };
  it("unfulfilled, no tracking → ok", () => expect(guardAgainstDoubleShip(v)).toEqual({ ok: true }));
  it("existing tracking from any courier blocks", () =>
    expect(guardAgainstDoubleShip({ ...v, trackingNumbers: ["80211903553"] })).toMatchObject({ ok: false, reason: "HAS_TRACKING" }));
  it("fulfilled / partial blocks", () => {
    expect(guardAgainstDoubleShip({ ...v, displayFulfillmentStatus: "FULFILLED" })).toMatchObject({ ok: false, reason: "ALREADY_FULFILLED" });
    expect(guardAgainstDoubleShip({ ...v, displayFulfillmentStatus: "PARTIALLY_FULFILLED" })).toMatchObject({ ok: false, reason: "ALREADY_FULFILLED" });
  });
  it("cancelled and unknown status block", () => {
    expect(guardAgainstDoubleShip({ ...v, cancelledAt: "2026-12-08T10:00:00Z" })).toMatchObject({ ok: false, reason: "CANCELLED" });
    expect(guardAgainstDoubleShip({ ...v, displayFulfillmentStatus: null })).toMatchObject({ ok: false, reason: "STATUS_NOT_UNFULFILLED" });
  });
});
