import type { Metadata } from "next";
import { publicTrack } from "@/lib/live";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Track your order · Sanskrit Again", robots: { index: false, follow: false } };

const STEPS = [
  { key: "BOOKED", label: "Order packed" },
  { key: "IN_TRANSIT", label: "In transit" },
  { key: "OUT_FOR_DELIVERY", label: "Out for delivery" },
  { key: "DELIVERED", label: "Delivered" },
] as const;
const stepIndex = (s: string | null) => s === "DELIVERED" ? 3 : s === "OUT_FOR_DELIVERY" ? 2 : s === "IN_TRANSIT" || s === "PICKED_UP" || s === "NDR" ? 1 : s === "BOOKED" ? 0 : -1;
const NOTE: Record<string, string> = {
  NDR: "The courier could not deliver on the last attempt. They will try again — please keep your phone reachable. Need help? Message us on WhatsApp.",
  RTO_INITIATED: "This parcel is being returned to us. Please message us on WhatsApp so we can help.",
  RTO_IN_TRANSIT: "This parcel is being returned to us. Please message us on WhatsApp so we can help.",
  RTO_DELIVERED: "This parcel has been returned to us. Please message us on WhatsApp.",
  CANCELLED: "This shipment was cancelled. Please message us on WhatsApp.",
  LOST: "We are checking this shipment with the courier. Please message us on WhatsApp.",
};
const fmt = (d: Date) => d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export default async function Track({ searchParams }: { searchParams: Promise<{ awb?: string }> }) {
  const { awb = "" } = await searchParams;
  const t = awb ? await publicTrack(awb) : null;
  const idx = stepIndex(t?.status ?? null);
  const events = t ? [...t.events].reverse() : [];
  return (
    <div className="trk">
      <style>{CSS}</style>
      <header className="trk-head"><span className="trk-logo" aria-hidden>स</span><div><b>Sanskrit Again</b><small>Track your order</small></div></header>
      <form className="trk-search" method="get">
        <input name="awb" defaultValue={awb} placeholder="Enter tracking (AWB) number" aria-label="Tracking number" inputMode="numeric" />
        <button>Track</button>
      </form>
      {awb && !t && <p className="trk-card">We could not find live updates for <b>{awb}</b> yet. Updates usually appear a few hours after pickup. Please check again later or message us on WhatsApp.</p>}
      {t && <section className="trk-card">
        <div className="trk-meta"><div><small>Tracking ID</small><b>{t.awb}</b></div><div><small>Courier</small><b>{t.courier}</b></div></div>
        <ol className="trk-steps">{STEPS.map((s, i) => <li key={s.key} className={i <= idx ? "done" : ""}><span className="trk-dot" aria-hidden />{s.label}</li>)}</ol>
        {t.status && NOTE[t.status] && <p className="trk-note">{NOTE[t.status]}</p>}
        <h2>Shipment updates</h2>
        <ul className="trk-events">{events.map((e, i) => <li key={i}><time>{fmt(e.occurredAt)}</time><span>{e.providerStatus.replace(/^[A-Z]{2}\//, "")}</span>{e.location && <small>{e.location.replace(/_/g, " ")}</small>}</li>)}</ul>
        <p className="trk-fresh">Last checked {fmt(t.fetchedAt)}</p>
      </section>}
      <a className="trk-shop" href="https://sanskritagain.com">Explore more pandulipi at sanskritagain.com →</a>
    </div>
  );
}

const CSS = `
.trk{max-width:640px;margin:0 auto;padding:1.25rem 1rem 3rem;font:15px/1.5 "IBM Plex Sans",system-ui,sans-serif;color:#1b2333}
.trk-head{display:flex;gap:.7rem;align-items:center;margin-bottom:1rem}.trk-head small{display:block;color:#5d6879}
.trk-logo{width:40px;height:40px;border-radius:10px;background:#8c2f1b;color:#fff;display:grid;place-items:center;font-size:1.3rem;font-weight:600}
.trk-search{display:flex;gap:.5rem;margin-bottom:1rem}.trk-search input{flex:1;min-height:46px;border:1px solid #d5dae2;border-radius:10px;padding:0 .8rem;font:inherit}
.trk-search button{min-height:46px;padding:0 1.2rem;border:0;border-radius:10px;background:#8c2f1b;color:#fff;font:inherit;font-weight:600;cursor:pointer}
.trk-card{background:#fff;border:1px solid #e1e5ec;border-radius:14px;padding:1rem 1.1rem;margin-bottom:1rem}
.trk-meta{display:flex;gap:2rem;margin-bottom:1rem}.trk-meta small{display:block;color:#5d6879}
.trk-steps{list-style:none;padding:0;margin:0 0 1rem;display:grid;grid-template-columns:repeat(4,1fr);gap:.3rem;font-size:.82rem;color:#8b94a3}
.trk-steps li{display:grid;justify-items:center;text-align:center;gap:.35rem}.trk-steps li.done{color:#17663f;font-weight:600}
.trk-dot{width:14px;height:14px;border-radius:50%;background:#d5dae2}.done .trk-dot{background:#17663f}
.trk-note{background:#fdf2df;color:#7a4500;border-radius:10px;padding:.6rem .8rem}
.trk-card h2{font-size:1rem;margin:.5rem 0}
.trk-events{list-style:none;padding:0;margin:0;border-left:2px solid #e1e5ec}.trk-events li{position:relative;padding:0 0 .9rem 1rem;display:grid}
.trk-events li::before{content:"";position:absolute;left:-6px;top:6px;width:10px;height:10px;border-radius:50%;background:#8c2f1b}
.trk-events time{font-size:.8rem;color:#5d6879}.trk-events small{color:#5d6879}
.trk-fresh{font-size:.78rem;color:#8b94a3;margin:.5rem 0 0}
.trk-shop{display:block;text-align:center;color:#8c2f1b;font-weight:600}
`;
