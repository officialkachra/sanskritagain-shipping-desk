/**
 * Delhivery MCP server (stateless, Streamable HTTP, JSON responses only).
 *
 * Lets Claude talk to Delhivery through the official B2C API token instead of the Delhivery One web panel,
 * so nobody has to log in to the browser. Mounted by apps/web at /api/mcp/<MCP_SECRET>.
 *
 * Safety:
 *  - Read tools need DELHIVERY_LIVE_READ=true (or LIVE_WRITE). Write tools need DELHIVERY_LIVE_WRITE=true.
 *  - Write tools carry destructiveHint so the MCP client asks the human before each call.
 *  - The API token is read from env only and is never echoed in any tool result or error.
 *
 * Endpoints (Delhivery One B2C developer docs):
 *  track            GET  /api/v1/packages/json/?waybill=<csv>&ref_ids=<csv>
 *  pincode          GET  /c/api/pin-codes/json/?filter_codes=<pin>
 *  shipping cost    GET  /api/kinko/v1/invoice/charges/.json?md=S|E&ss=Delivered&o_pin&d_pin&cgm&pt=Pre-paid|COD
 *  label            GET  /api/p/packing_slip?wbns=<csv>&pdf=true&pdf_size=A4|4R
 *  create           POST /api/cmu/create.json      (form: format=json&data=<json>)
 *  edit / cancel    POST /api/p/edit               (json)
 *  NDR action       POST /api/p/update             (json: {data:[{waybill, act:"RE-ATTEMPT"}]})
 *  NDR UPL status   GET  /api/cmu/get_bulk_upl/<upl>?verbose=true
 *  pickup request   POST /fm/request/new/          (json)
 * Support tickets are NOT in Delhivery's public API — those still need the panel.
 */

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface DelhiveryMcpEnv {
  token?: string;
  baseUrl: string;
  pickupLocation?: string;
  canRead: boolean;
  canWrite: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function delhiveryMcpEnvFrom(env: Record<string, string | undefined>): DelhiveryMcpEnv {
  const write = env.DELHIVERY_LIVE_WRITE === "true";
  return {
    token: env.DELHIVERY_API_TOKEN?.trim() || undefined,
    baseUrl: env.DELHIVERY_ENV === "production" ? "https://track.delhivery.com" : "https://staging-express.delhivery.com",
    pickupLocation: env.DELHIVERY_PICKUP_LOCATION?.trim() || undefined,
    canRead: write || env.DELHIVERY_LIVE_READ === "true",
    canWrite: write,
  };
}

type Json = Record<string, unknown>;
type JsonSchema = { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
interface ToolDef {
  name: string; title: string; description: string; inputSchema: JsonSchema; write: boolean;
  run: (args: Json, ctx: Ctx) => Promise<unknown>;
}

class ToolError extends Error {}

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : []).map(str).filter(Boolean);
const num = (v: unknown, name: string, opt = false): number | undefined => {
  if (v === undefined || v === null || v === "") { if (opt) return undefined; throw new ToolError(`${name} is required`); }
  const n = Number(v); if (!Number.isFinite(n) || n <= 0) throw new ToolError(`${name} must be a positive number`); return n;
};
const pin = (v: unknown, name = "pincode") => { const p = str(v); if (!/^\d{6}$/.test(p)) throw new ToolError(`${name} must be 6 digits`); return p; };
const awbList = (v: unknown, max = 50) => {
  const a = list(v); if (!a.length) throw new ToolError("give at least one AWB");
  if (a.length > max) throw new ToolError(`max ${max} AWBs per call`);
  a.forEach(x => { if (!/^[A-Za-z0-9-]{6,30}$/.test(x)) throw new ToolError(`bad AWB: ${x}`); }); return a;
};

class Ctx {
  constructor(private e: DelhiveryMcpEnv) {}
  get pickupLocation() { return this.e.pickupLocation; }
  async call(path: string, init: RequestInit = {}): Promise<unknown> {
    const f = this.e.fetchImpl ?? fetch;
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), this.e.timeoutMs ?? 25000);
    let res: Response;
    try {
      res = await f(`${this.e.baseUrl}${path}`, { ...init, signal: ctl.signal,
        headers: { Accept: "application/json", Authorization: `Token ${this.e.token}`, ...(init.headers ?? {}) } });
    } catch { throw new ToolError("Delhivery did not answer in time (outcome unknown for writes — check before retrying)"); }
    finally { clearTimeout(t); }
    const text = await res.text();
    let body: unknown; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
    if (res.status === 401 || res.status === 403) throw new ToolError(`Delhivery rejected the token (HTTP ${res.status}). Check DELHIVERY_API_TOKEN / DELHIVERY_ENV.`);
    if (!res.ok) throw new ToolError(`Delhivery HTTP ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
    return body;
  }
}

/* ---------- result shapers (defensive: Delhivery shapes vary, never throw on odd fields) ---------- */

const g = (o: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((a, k) => (a && typeof a === "object" ? (a as Json)[k] : undefined), o);

export function summariseTracking(raw: unknown) {
  const rows = (g(raw, "ShipmentData") as unknown[]) ?? [];
  return rows.map(r => {
    const s = g(r, "Shipment") as Json | undefined;
    const scans = ((g(s, "Scans") as unknown[]) ?? []).map(x => g(x, "ScanDetail") as Json).filter(Boolean);
    return {
      awb: str(g(s, "AWB")), order: str(g(s, "ReferenceNo")),
      status: str(g(s, "Status", "Status")), statusType: str(g(s, "Status", "StatusType")),
      location: str(g(s, "Status", "StatusLocation")), at: str(g(s, "Status", "StatusDateTime")),
      remark: str(g(s, "Status", "Instructions")),
      destination: str(g(s, "Destination")), consignee: str(g(s, "Consignee", "Name")),
      pickedUp: str(g(s, "PickUpDate")), expectedDelivery: str(g(s, "ExpectedDeliveryDate") ?? g(s, "PromisedDeliveryDate")),
      attempts: scans.filter(x => /attempt|undelivered|ndr/i.test(`${str(x.Scan)} ${str(x.Instructions)}`)).length,
      lastScans: scans.slice(-5).reverse().map(x => ({ at: str(x.ScanDateTime), scan: str(x.Scan), where: str(x.ScannedLocation), note: str(x.Instructions) })),
    };
  });
}

/* ---------- tools ---------- */

const TOOLS: ToolDef[] = [
  {
    name: "track_shipments", title: "Track Delhivery shipments", write: false,
    description: "Current status, last scans, attempt count and expected date for up to 50 shipments. Pass AWBs and/or order numbers (e.g. SA69212).",
    inputSchema: { type: "object", properties: {
      awbs: { type: "array", items: { type: "string" }, description: "Delhivery waybill numbers" },
      order_ids: { type: "array", items: { type: "string" }, description: "Order reference numbers, e.g. SA69212" } } },
    run: async (a, c) => {
      const awbs = list(a.awbs), refs = list(a.order_ids);
      if (!awbs.length && !refs.length) throw new ToolError("give awbs or order_ids");
      if (awbs.length + refs.length > 50) throw new ToolError("max 50 per call");
      const raw = await c.call(`/api/v1/packages/json/?waybill=${awbs.map(encodeURIComponent).join(",")}&ref_ids=${refs.map(encodeURIComponent).join(",")}`);
      const out = summariseTracking(raw);
      return out.length ? out : { found: 0, raw: JSON.stringify(raw).slice(0, 400) };
    },
  },
  {
    name: "check_pincode", title: "Check pincode serviceability", write: false,
    description: "Whether Delhivery delivers to a pincode, and if prepaid / COD / pickup are available there.",
    inputSchema: { type: "object", properties: { pincode: { type: "string" } }, required: ["pincode"] },
    run: async (a, c) => {
      const raw = await c.call(`/c/api/pin-codes/json/?filter_codes=${pin(a.pincode)}`);
      const d = (g(raw, "delivery_codes") as unknown[]) ?? [];
      if (!d.length) return { pincode: str(a.pincode), serviceable: false };
      const p = g(d[0], "postal_code") as Json;
      return { pincode: str(p.pin), serviceable: true, city: str(p.city), district: str(p.district), state: str(p.state_code),
        prepaid: str(p.pre_paid) === "Y", cod: str(p.cod) === "Y", pickup: str(p.pickup) === "Y", remark: str(p.remarks) };
    },
  },
  {
    name: "estimate_shipping_cost", title: "Estimate shipping charge", write: false,
    description: "Delhivery's charge for a parcel between two pincodes (Surface or Express, prepaid or COD).",
    inputSchema: { type: "object", properties: {
      origin_pincode: { type: "string", description: "warehouse pincode" },
      destination_pincode: { type: "string" }, weight_g: { type: "number" },
      mode: { type: "string", enum: ["Surface", "Express"] }, payment: { type: "string", enum: ["Prepaid", "COD"] } },
      required: ["origin_pincode", "destination_pincode", "weight_g"] },
    run: async (a, c) => {
      const md = str(a.mode) === "Express" ? "E" : "S", pt = str(a.payment) === "COD" ? "COD" : "Pre-paid";
      return c.call(`/api/kinko/v1/invoice/charges/.json?md=${md}&ss=Delivered&o_pin=${pin(a.origin_pincode, "origin_pincode")}&d_pin=${pin(a.destination_pincode, "destination_pincode")}&cgm=${num(a.weight_g, "weight_g")}&pt=${pt}`);
    },
  },
  {
    name: "get_label_links", title: "Get shipping label PDFs", write: false,
    description: "Download links for shipping labels (4R thermal by default, or A4).",
    inputSchema: { type: "object", properties: { awbs: { type: "array", items: { type: "string" } }, size: { type: "string", enum: ["4R", "A4"] } }, required: ["awbs"] },
    run: async (a, c) => {
      const raw = await c.call(`/api/p/packing_slip?wbns=${awbList(a.awbs).join(",")}&pdf=true&pdf_size=${str(a.size) === "A4" ? "A4" : "4R"}`);
      const pk = (g(raw, "packages") as Json[]) ?? [];
      return pk.map(p => ({ awb: str(p.wbn), url: str(p.pdf_download_link) }));
    },
  },
  {
    name: "ndr_status", title: "Check NDR action result", write: false,
    description: "Result of an earlier NDR re-attempt request, using the request id (UPL) that ndr_reattempt returned.",
    inputSchema: { type: "object", properties: { request_id: { type: "string" } }, required: ["request_id"] },
    run: async (a, c) => {
      const id = str(a.request_id); if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) throw new ToolError("bad request_id");
      return c.call(`/api/cmu/get_bulk_upl/${encodeURIComponent(id)}?verbose=true`);
    },
  },
  {
    name: "ndr_reattempt", title: "Re-attempt delivery (NDR)", write: true,
    description: "Ask Delhivery to re-attempt delivery for undelivered (NDR) shipments. Shipments already at max attempts are refused by Delhivery. Returns a request id for ndr_status.",
    inputSchema: { type: "object", properties: { awbs: { type: "array", items: { type: "string" } } }, required: ["awbs"] },
    run: async (a, c) => c.call("/api/p/update", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: awbList(a.awbs).map(w => ({ waybill: w, act: "RE-ATTEMPT" })) }) }),
  },
  {
    name: "update_shipment", title: "Edit shipment weight / box / phone / address", write: true,
    description: "Change weight (grams), box size (cm), consignee phone, name or address of a shipment that is not yet picked up.",
    inputSchema: { type: "object", properties: {
      awb: { type: "string" }, weight_g: { type: "number" }, length_cm: { type: "number" }, breadth_cm: { type: "number" }, height_cm: { type: "number" },
      phone: { type: "string" }, name: { type: "string" }, address: { type: "string" } }, required: ["awb"] },
    run: async (a, c) => {
      const body: Json = { waybill: awbList([a.awb], 1)[0] };
      const w = num(a.weight_g, "weight_g", true), l = num(a.length_cm, "length_cm", true), b = num(a.breadth_cm, "breadth_cm", true), h = num(a.height_cm, "height_cm", true);
      if (w) body.gm = w; if (l) body.shipment_length = l; if (b) body.shipment_width = b; if (h) body.shipment_height = h;
      if (str(a.phone)) body.phone = str(a.phone); if (str(a.name)) body.name = str(a.name); if (str(a.address)) body.add = str(a.address);
      if (Object.keys(body).length === 1) throw new ToolError("nothing to change");
      return c.call("/api/p/edit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    },
  },
  {
    name: "cancel_shipment", title: "Cancel a shipment", write: true,
    description: "Cancel a Delhivery shipment that has not been picked up yet.",
    inputSchema: { type: "object", properties: { awb: { type: "string" } }, required: ["awb"] },
    run: async (a, c) => c.call("/api/p/edit", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ waybill: awbList([a.awb], 1)[0], cancellation: "true" }) }),
  },
  {
    name: "create_shipment", title: "Book a new Delhivery shipment", write: true,
    description: "Book one forward shipment from the registered pickup warehouse and get an AWB. Use the packing-sheet box size and weight. Do not book an order that is already shipped from the Delhivery panel.",
    inputSchema: { type: "object", properties: {
      order_id: { type: "string" }, name: { type: "string" }, phone: { type: "string" }, address: { type: "string" },
      city: { type: "string" }, state: { type: "string" }, pincode: { type: "string" },
      payment: { type: "string", enum: ["Prepaid", "COD"] }, cod_amount: { type: "number" }, order_value: { type: "number" },
      products: { type: "string" }, weight_g: { type: "number" }, length_cm: { type: "number" }, breadth_cm: { type: "number" }, height_cm: { type: "number" },
      mode: { type: "string", enum: ["Surface", "Express"] } },
      required: ["order_id", "name", "phone", "address", "pincode", "payment", "weight_g", "length_cm", "breadth_cm", "height_cm"] },
    run: async (a, c) => {
      if (!c.pickupLocation) throw new ToolError("DELHIVERY_PICKUP_LOCATION is not set");
      const cod = str(a.payment) === "COD";
      const sh = { order: str(a.order_id), name: str(a.name), phone: str(a.phone), add: str(a.address), city: str(a.city), state: str(a.state),
        pin: pin(a.pincode), country: "India", payment_mode: cod ? "COD" : "Prepaid", cod_amount: cod ? num(a.cod_amount, "cod_amount") : 0,
        total_amount: num(a.order_value, "order_value", true) ?? "", products_desc: str(a.products),
        weight: num(a.weight_g, "weight_g"), shipment_length: num(a.length_cm, "length_cm"), shipment_width: num(a.breadth_cm, "breadth_cm"),
        shipment_height: num(a.height_cm, "height_cm"), shipping_mode: str(a.mode) === "Express" ? "Express" : "Surface", waybill: "" };
      if (!sh.order || !sh.name || !sh.add || !/^\+?\d{10,13}$/.test(sh.phone.replace(/\s/g, ""))) throw new ToolError("order_id, name, address and a valid phone are required");
      const data = { shipments: [sh], pickup_location: { name: c.pickupLocation } };
      const raw = await c.call("/api/cmu/create.json", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `format=json&data=${encodeURIComponent(JSON.stringify(data))}` });
      const p = ((g(raw, "packages") as Json[]) ?? [])[0];
      return { ok: Boolean(g(raw, "success")) && str(p?.status) === "Success", awb: str(p?.waybill), order: str(p?.refnum ?? sh.order),
        status: str(p?.status), remarks: p?.remarks ?? g(raw, "rmk") ?? null };
    },
  },
  {
    name: "create_pickup_request", title: "Schedule a pickup", write: true,
    description: "Ask Delhivery to send a pickup to the registered warehouse on a date/time for a number of packages.",
    inputSchema: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD" }, time: { type: "string", description: "HH:MM (24h), e.g. 14:00" },
      package_count: { type: "number" } }, required: ["date", "time", "package_count"] },
    run: async (a, c) => {
      if (!c.pickupLocation) throw new ToolError("DELHIVERY_PICKUP_LOCATION is not set");
      const d = str(a.date), t = str(a.time);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new ToolError("date must be YYYY-MM-DD");
      if (!/^\d{2}:\d{2}(:\d{2})?$/.test(t)) throw new ToolError("time must be HH:MM");
      return c.call("/fm/request/new/", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pickup_location: c.pickupLocation, pickup_date: d, pickup_time: t.length === 5 ? `${t}:00` : t,
          expected_package_count: Math.round(num(a.package_count, "package_count")!) }) });
    },
  },
];

/* ---------- JSON-RPC / MCP plumbing ---------- */

interface RpcReq { jsonrpc?: string; id?: string | number | null; method?: string; params?: Json }
const ok = (id: RpcReq["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const err = (id: RpcReq["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export function listTools(e: DelhiveryMcpEnv) {
  return TOOLS.filter(t => (t.write ? e.canWrite : e.canRead)).map(t => ({
    name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: !t.write, destructiveHint: t.write, idempotentHint: !t.write, openWorldHint: true },
  }));
}

async function handleOne(m: RpcReq, e: DelhiveryMcpEnv): Promise<unknown | null> {
  const isNotification = m.id === undefined;
  switch (m.method) {
    case "initialize":
      return ok(m.id, { protocolVersion: str(g(m.params, "protocolVersion")) || MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sanskritagain-delhivery", title: "SanskritAgain · Delhivery", version: "1.0.0" },
        instructions: "Delhivery tools for SanskritAgain (Jaipur). Never book Telugu/Kannada calendars, wall frames or posters. Use packing-sheet box sizes and weights. Support tickets are not available through this API." });
    case "ping": return ok(m.id, {});
    case "tools/list": return ok(m.id, { tools: listTools(e) });
    case "tools/call": {
      const name = str(g(m.params, "name")); const args = (g(m.params, "arguments") as Json) ?? {};
      const t = TOOLS.find(x => x.name === name);
      if (!t) return err(m.id, -32602, `unknown tool ${name}`);
      const text = (s: string, isError = false) => ok(m.id, { content: [{ type: "text", text: s }], isError });
      if (!e.token) return text("Delhivery API token is not configured on the server (DELHIVERY_API_TOKEN).", true);
      if (t.write ? !e.canWrite : !e.canRead) return text(`${name} is switched off. Set ${t.write ? "DELHIVERY_LIVE_WRITE" : "DELHIVERY_LIVE_READ"}=true in Vercel.`, true);
      try { return text(JSON.stringify(await t.run(args, new Ctx(e)), null, 1)); }
      catch (x) { return text(x instanceof ToolError ? x.message : "Unexpected error talking to Delhivery", true); }
    }
    default:
      if (isNotification) return null; // notifications/initialized etc.
      return err(m.id, -32601, `method not found: ${m.method}`);
  }
}

/** Handle one POST body (single message or batch). Returns null when only notifications were sent (→ HTTP 202). */
export async function handleMcpPost(body: unknown, e: DelhiveryMcpEnv): Promise<unknown | null> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(b => handleOne(b as RpcReq, e)))).filter(x => x !== null);
    return out.length ? out : null;
  }
  if (!body || typeof body !== "object") return err(null, -32700, "parse error");
  return handleOne(body as RpcReq, e);
}

/** Constant-time compare for the URL secret. */
export function secretMatches(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected || expected.length < 24) return false;
  let diff = given.length ^ expected.length;
  for (let i = 0; i < Math.max(given.length, expected.length); i++) diff |= (given.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  return diff === 0;
}
