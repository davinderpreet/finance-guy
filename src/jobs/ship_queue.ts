// Ship queue worker: processes finance.ship_requests (see migrations/017). Runs every minute from the scheduler.
//   quote -> Stallion POST /rates (nothing created or paid), stores all rates + the cheapest
//   buy   -> guards -> POST /shipments -> GET /rates/{id} -> cheapest (<= max_total) -> POST /labels/{id}
//            -> Best Buy OR23 (tracking) -> OR24 (ship). A failed Best Buy step is retried on the next run;
//            the label is never bought twice (Idempotency-Key per order + unique index + label_bought status).
// Usage (one-off): run ship_queue [--dry]
import { db } from "../db.js";
import { stallionSend, stallionGet, stallionConfigured } from "../lib/stallion.js";
import { getOrders, miraklGet, miraklSend } from "../lib/mirakl.js";
import { buildStallionShipment, pickCheapest, bbCarrier, type Rate, type ShipTo, type ShipLine, type ReturnAddress } from "../lib/shipping.js";

const upd = (id: number, f: Record<string, unknown>) => {
  const keys = Object.keys(f);
  return db().query(`UPDATE finance.ship_requests SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1`,
    [id, ...keys.map((k) => (k === "rates" ? JSON.stringify(f[k]) : f[k]))]);
};
const ratesOf = (r: any): Rate[] => (Array.isArray(r?.data) ? r.data : Array.isArray(r) ? r : r?.data?.rates ?? []).map((x: any) => ({
  service: x.service, service_name: x.service_name, carrier: x.carrier, total: Number(x.total),
  estimated_delivery_days: x.estimated_delivery_days, trackable: x.trackable,
}));

/** Address + lines from Best Buy (Mirakl OR11), so the label always matches what Best Buy has. */
async function loadOrder(orderId: string): Promise<{ state: string; to: ShipTo; lines: ShipLine[] }> {
  const [o] = (await getOrders([orderId])) as any[];
  if (!o) throw new Error(`Best Buy order ${orderId} not found`);
  const a = o.customer?.shipping_address ?? {};
  const name = [a.firstname, a.lastname].filter(Boolean).join(" ") || [o.customer?.firstname, o.customer?.lastname].filter(Boolean).join(" ");
  const to: ShipTo = {
    name, address1: a.street_1, address2: a.street_2 ?? null, city: a.city,
    province_code: a.state ?? a.state_code ?? "", postal_code: a.zip_code ?? "", country_code: a.country_iso_code ?? (a.country === "Canada" ? "CA" : a.country ?? "CA"),
    phone: a.phone ?? a.phone_secondary ?? null,
    email: o.customer_notification_email ?? o.customer?.email ?? null,   // Best Buy's masked relay address
  };
  for (const [k, v] of Object.entries({ name: to.name, address1: to.address1, city: to.city, province: to.province_code, postal: to.postal_code }))
    if (!v) throw new Error(`Best Buy order ${orderId} is missing shipping ${k}`);
  const lines = (o.order_lines ?? [])
    .filter((l: any) => !["CANCELED", "REFUSED"].includes(l.order_line_state))
    .map((l: any) => ({ sku: l.offer_sku ?? null, title: l.product_title ?? l.offer_sku ?? "Item", quantity: Number(l.quantity ?? 1) }));
  if (!lines.length) throw new Error(`Best Buy order ${orderId} has no open lines`);
  return { state: o.order_state, to, lines };
}

/** LDAS return address: finance.app_settings 'ship_return_address' (JSON), or SHIP_RETURN_JSON env. Never guessed:
 *  Stallion's /locations are Stallion's own drop-off branches, not our address. */
async function returnAddress(): Promise<ReturnAddress> {
  const row = (await db().query(`SELECT value FROM finance.app_settings WHERE key = 'ship_return_address'`)).rows[0];
  let r: ReturnAddress | null = row?.value ?? (process.env.SHIP_RETURN_JSON ? JSON.parse(process.env.SHIP_RETURN_JSON) : null);
  if (!r) {
    // Davinder 2026-11-29: "usually it's the Stallion address" -> copy the return address the team's labels already
    // use, from the most recent outbound Stallion shipment, and save it (visible + editable in app_settings).
    const last = (await db().query(`SELECT stallion_shipment_id FROM finance.shipping_labels
      WHERE NOT is_return AND stallion_shipment_id IS NOT NULL ORDER BY created_at DESC LIMIT 5`)).rows;
    for (const l of last) {
      const sh = (await stallionGet(`/shipments/${l.stallion_shipment_id}`))?.data ?? {};
      const ra = sh.return_address ?? sh.from_address;
      if (ra?.address1) {
        r = { name: ra.name, company: ra.company ?? null, address1: ra.address1, address2: ra.address2 ?? null, city: ra.city,
          province_code: ra.province_code, postal_code: ra.postal_code, country_code: ra.country_code ?? "CA", phone: ra.phone, email: ra.email };
        await db().query(`INSERT INTO finance.app_settings (key, value, note) VALUES ('ship_return_address', $1, $2)
          ON CONFLICT (key) DO NOTHING`, [JSON.stringify(r), `copied from Stallion shipment ${l.stallion_shipment_id} (${sh.return_address ? "return_address" : "from_address"})`]);
        break;
      }
    }
  }
  if (!r) throw new Error("LDAS return address not set (finance.app_settings key ship_return_address)");
  const missing = (["name", "address1", "city", "province_code", "postal_code", "country_code", "phone", "email"] as const).filter((k) => !r[k]);
  if (missing.length) throw new Error(`LDAS return address is missing ${missing.join(", ")}`);
  return r;
}

let carriersCache: { code: string; label: string }[] | null = null;
async function bbCarriers() {
  if (!carriersCache) {
    try { carriersCache = ((await miraklGet("/shipping/carriers", {})).carriers ?? []).map((c: any) => ({ code: c.code, label: c.label ?? c.code })); }
    catch (e: any) { console.log(`ship_queue: carrier list unavailable (${e?.message}); using carrier name + URL`); carriersCache = []; }
  }
  return carriersCache!;
}

/** Best Buy side: OR23 tracking, then OR24 ship. Each step is recorded so a retry resumes where it stopped. */
async function markShipped(r: any) {
  if (!r.bb_tracking_sent) {
    const body = bbCarrier({ service: r.service, service_name: r.service_name, carrier: r.carrier, total: Number(r.total) }, r.tracking_number, await bbCarriers());
    await miraklSend("PUT", `/orders/${encodeURIComponent(r.order_id)}/tracking`, body);
    await upd(r.id, { bb_tracking_sent: true, error: null });
  }
  if (!r.bb_shipped) {
    await miraklSend("PUT", `/orders/${encodeURIComponent(r.order_id)}/ship`);
    await upd(r.id, { bb_shipped: true, status: "shipped", error: null });
  }
}

async function processOne(r: any, dry: boolean) {
  // Resume: label already bought, Best Buy not done yet.
  if (r.status === "label_bought") { if (!dry) await markShipped(r); return; }

  const { state, to, lines } = await loadOrder(r.order_id);
  const shipment = buildStallionShipment(r.order_id, to, lines, await returnAddress(), process.env.STALLION_SHIP_TYPE ?? "courier");

  if (r.action === "quote") {
    const rates = ratesOf(await stallionSend("POST", "/rates", shipment.shipments[0]));
    const best = pickCheapest(rates);
    if (!best) throw new Error("no trackable rates returned");
    await upd(r.id, { status: "quoted", rates, service: best.service, service_name: best.service_name ?? null, carrier: best.carrier ?? null, total: best.total, error: null });
    console.log(`ship_queue quote ${r.order_id}: ${best.service_name ?? best.service} $${best.total} (${rates.length} rates)`);
    return;
  }

  // ---- buy guards ----
  if (state !== "SHIPPING") return void (await upd(r.id, { status: "skipped", error: `Best Buy order is ${state}, not awaiting shipment` }));
  const existing = await db().query(
    `SELECT 1 FROM finance.shipping_labels WHERE bb_order_id = $1 AND NOT is_return
     UNION ALL SELECT 1 FROM finance.ship_requests WHERE order_id = $1 AND id <> $2 AND status IN ('label_bought','shipped')`, [r.order_id, r.id]);
  if (existing.rowCount) return void (await upd(r.id, { status: "skipped", error: "order already has a Stallion label" }));
  if (dry) { console.log("ship_queue dry: would create shipment", JSON.stringify(shipment)); return; }

  // ---- create shipment (unpaid), re-quote on it, buy the cheapest ----
  let sid = r.stallion_shipment_id as string | null;
  if (!sid) {
    const created = await stallionSend("POST", "/shipments", shipment, `ship-create-${r.order_id}-${r.id}`);
    const s = created?.data?.shipments?.[0];
    if (!s?.id) throw new Error(`Stallion did not create the shipment: ${JSON.stringify(created?.data?.errors ?? created).slice(0, 300)}`);
    sid = String(s.id);
    await upd(r.id, { stallion_shipment_id: sid });
  }
  const rates = ratesOf(await stallionGet(`/rates/${sid}`));
  const best = pickCheapest(rates);
  if (!best) throw new Error("no trackable rates returned");
  await upd(r.id, { rates, service: best.service, service_name: best.service_name ?? null, carrier: best.carrier ?? null, total: best.total });
  if (best.total > Number(r.max_total))
    return void (await upd(r.id, { status: "needs_approval", error: `cheapest is $${best.total}, above the $${r.max_total} limit` }));

  const label = (await stallionSend("POST", `/labels/${sid}`, { service: best.service, label_format: "pdf" }, `ship-label-${r.order_id}`))?.data ?? {};
  const tracking = label.tracking_number ?? label.tracking_code;
  if (!tracking) throw new Error(`label bought but no tracking number returned: ${JSON.stringify(label).slice(0, 300)}`);
  await upd(r.id, { status: "label_bought", tracking_number: tracking, label_url: label.label_url ?? null, total: Number(label.rate?.total ?? best.total), error: null });
  console.log(`ship_queue bought ${r.order_id}: ${best.service_name ?? best.service} $${label.rate?.total ?? best.total} ${tracking}`);

  await markShipped({ ...r, status: "label_bought", tracking_number: tracking, service: best.service, service_name: best.service_name, carrier: best.carrier, total: best.total });
}

export async function run(args: string[]) {
  const dry = args.includes("--dry");
  if (!stallionConfigured()) { console.log("ship_queue: STALLION_API_TOKEN not set"); return; }
  const rows = (await db().query(`SELECT * FROM finance.ship_requests WHERE status IN ('pending','label_bought') ORDER BY id LIMIT 20`)).rows;
  for (const r of rows) {
    try { await processOne(r, dry); }
    catch (e: any) {
      const msg = String(e?.message ?? e);
      console.error(`ship_queue ${r.order_id} failed: ${msg}`);
      // A failure after the label was bought stays 'label_bought' so only the Best Buy step is retried.
      await upd(r.id, r.status === "label_bought" || (await db().query("SELECT status FROM finance.ship_requests WHERE id=$1", [r.id])).rows[0]?.status === "label_bought"
        ? { error: msg } : { status: "failed", error: msg });
    }
  }
}
