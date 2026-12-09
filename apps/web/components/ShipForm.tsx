"use client";
import { useActionState, useState } from "react";
import type { ShipState } from "@/app/ship/actions";

export interface ShipRow { gid: string; name: string; status: "READY" | "REVIEW" | "HOLD" | "BLOCKED"; why: string; pkg: string; payment: string; city: string }

export function ShipForm({ action, rows, couriers }: { action: (s: ShipState, fd: FormData) => Promise<ShipState>; rows: ShipRow[]; couriers: { key: string; label: string }[] }) {
  const [state, act, pending] = useActionState(action, undefined);
  const [includeReview, setIncludeReview] = useState(false);
  const selectable = (r: ShipRow) => r.status === "READY" || (r.status === "REVIEW" && includeReview);
  const ready = rows.filter(selectable).length;
  return (
    <form action={act}>
      <div className="toolbar">
        <label className="lbl">Courier<select name="courier" className="inp">{couriers.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}</select></label>
        <label className="lbl"><span><input type="checkbox" name="includeReview" checked={includeReview} onChange={e => setIncludeReview(e.target.checked)} /> Include REVIEW (packing estimate)</span></label>
        <label className="lbl"><span><input type="checkbox" name="notify" defaultChecked={false} /> Shopify email to customer</span></label>
        <label className="lbl grow"><span><input type="checkbox" name="confirm" /> I checked the list — book {ready} order(s) and charge the courier wallet</span></label>
        <button className="btn btn-primary" disabled={pending || ready === 0}>{pending ? "Booking…" : `Book ${ready} order(s)`}</button>
      </div>
      {state && <p className={`msg ${state.ok ? "ok" : "bad"}`} role="status">{state.message}</p>}
      {state?.labels && state.labels.length > 0 && <div className="panel"><h2>Labels (4×6)</h2><ul>{state.labels.map(l => <li key={l.awb}><a href={l.url} target="_blank" rel="noreferrer">{l.awb}</a></li>)}</ul></div>}
      {state?.results && <div className="tablewrap"><table className="grid"><thead><tr><th>Order</th><th>Result</th><th>AWB</th><th>Message</th></tr></thead>
        <tbody>{state.results.map(r => <tr key={r.order}><td>{r.order}</td><td><span className={`chip ${r.stage === "FULFILLED" ? "green" : r.stage === "BOOKED" ? "amber" : "red"}`}>{r.stage}</span></td><td>{r.awb ? <code>{r.awb}</code> : "—"}</td><td className="wrap">{r.message}</td></tr>)}</tbody></table></div>}
      <div className="tablewrap"><table className="grid">
        <thead><tr><th></th><th>Order</th><th>Status</th><th>Why</th><th>Box / weight</th><th>Payment</th><th>City</th></tr></thead>
        <tbody>{rows.map(r => (
          <tr key={r.gid}>
            <td>{selectable(r) ? <input type="checkbox" name="gid" value={r.gid} defaultChecked aria-label={`Select ${r.name}`} /> : null}</td>
            <td>{r.name}</td>
            <td><span className={`chip ${r.status === "READY" ? "green" : r.status === "REVIEW" ? "amber" : r.status === "HOLD" ? "grey" : "red"}`}>{r.status}</span></td>
            <td className="wrap">{r.why}</td><td>{r.pkg}</td><td>{r.payment}</td><td>{r.city}</td>
          </tr>))}
          {rows.length === 0 && <tr><td colSpan={7} className="empty">No unfulfilled orders in this range.</td></tr>}
        </tbody></table></div>
    </form>
  );
}
