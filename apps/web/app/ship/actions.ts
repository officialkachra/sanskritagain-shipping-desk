"use server";
import { revalidatePath } from "next/cache";
import type { BulkItemResult } from "@shipdesk/core";
import { requireCan } from "@/lib/auth";
import { labelLinks, runBulk, type CourierKey } from "@/lib/live";

export type ShipState = { ok: boolean; message: string; results?: BulkItemResult[]; labels?: { awb: string; url: string }[] } | undefined;

export async function shipSelected(_: ShipState, fd: FormData): Promise<ShipState> {
  const s = await requireCan("booking.book");
  if (fd.get("confirm") !== "on") return { ok: false, message: "Tick the confirmation box first." };
  const gids = fd.getAll("gid").map(String).filter(Boolean);
  if (!gids.length) return { ok: false, message: "Select at least one order." };
  if (gids.length > 400) return { ok: false, message: "Max 400 orders per run." };
  const courier = String(fd.get("courier")) as CourierKey;
  try {
    const results = await runBulk({ courier, orderGids: gids, includeReview: fd.get("includeReview") === "on", notifyCustomer: fd.get("notify") === "on", owner: s.user });
    const awbs = results.filter(r => r.awb).map(r => r.awb!);
    const labels = courier === "DELHIVERY" ? await labelLinks(awbs) : [];
    revalidatePath("/ship");
    const booked = results.filter(r => r.ok).length;
    return { ok: booked > 0, message: `${booked} of ${results.length} booked. ${results.filter(r => r.stage === "BOOKED").length} need a manual Shopify update.`, results, labels };
  } catch (e) { return { ok: false, message: (e as Error).message }; }
}
