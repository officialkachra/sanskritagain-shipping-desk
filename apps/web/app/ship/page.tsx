import { requireCan } from "@/lib/auth";
import { COURIERS, liveStatus, loadCandidates } from "@/lib/live";
import { ShipForm, type ShipRow } from "@/components/ShipForm";
import { shipSelected } from "./actions";

export const dynamic = "force-dynamic";
const todayIst = () => new Date(Date.now() + 330 * 60e3).toISOString().slice(0, 10);
const HOLD_TEXT: Record<string, string> = { REGIONAL_CALENDAR: "Telugu/Kannada calendar", POSTER_OR_FRAME: "Poster / frame", BULK_PACK: "Bulk pack (10+)", UNKNOWN_PRODUCT: "Product not in catalog" };

export default async function Ship({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  await requireCan("booking.book");
  const sp = await searchParams; const to = sp.to ?? todayIst();
  const from = sp.from ?? new Date(new Date(`${to}T00:00:00Z`).getTime() - 864e5).toISOString().slice(0, 10);
  const st = liveStatus();
  let rows: ShipRow[] = []; let error: string | null = null;
  try {
    rows = (await loadCandidates(from, to)).map(c => ({
      gid: c.orderGid, name: c.name, status: c.status,
      why: c.status === "BLOCKED" ? (!c.guard.ok ? c.guard.detail : c.problems.join("; ")) : c.status === "HOLD" ? c.holds.map(h => HOLD_TEXT[h] ?? h).join(", ")
        : c.status === "REVIEW" ? (c.packing.ok ? "Mixed items — size/weight is an estimate" : `Packing: ${c.packing.reason}`) : "",
      pkg: c.packing.ok ? `${c.packing.box.lengthCm}×${c.packing.box.breadthCm}×${c.packing.box.heightCm} · ${c.packing.weightG} g` : "—",
      payment: c.payment === "COD" ? `COD ₹${(c.codAmountPaise / 100).toFixed(0)}` : "Prepaid",
      city: c.destination ? `${c.destination.city} ${c.destination.pincode}` : "—",
    }));
  } catch (e) { error = (e as Error).message; }
  const order = { READY: 0, REVIEW: 1, HOLD: 2, BLOCKED: 3 } as const;
  rows.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
  const count = (s: ShipRow["status"]) => rows.filter(r => r.status === s).length;
  return (
    <div className="page">
      <div className="pagehead"><div><h1>Bulk ship (live)</h1>
        <p className="purpose">Unfulfilled Shopify orders → courier AWB → Shopify fulfillment with our tracking link. Each order is re-checked in Shopify right before booking.</p></div>
        <div className="headacts"><span className="sync">Shopify: {st.shopify} · Delhivery: {st.delhivery} · Velocity: {st.velocity} · Ledger: {st.ledger}</span></div></div>
      <form className="toolbar" method="get">
        <label className="lbl">From (IST)<input className="inp" type="date" name="from" defaultValue={from} /></label>
        <label className="lbl">To (IST)<input className="inp" type="date" name="to" defaultValue={to} /></label>
        <button className="btn btn-secondary">Load orders</button>
        <span className="sync">Ready {count("READY")} · Review {count("REVIEW")} · Hold {count("HOLD")} · Blocked {count("BLOCKED")}</span>
      </form>
      {error ? <p className="msg bad">{error}</p> : <ShipForm action={shipSelected} rows={rows} couriers={COURIERS.map(c => ({ key: c.key, label: c.label }))} />}
    </div>
  );
}
