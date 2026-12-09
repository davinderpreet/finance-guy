// Ship queue worker: processes finance.ship_requests (see migrations/017). Runs every minute from the scheduler.
//   quote -> Stallion POST /rates (nothing created or paid), stores all rates + the cheapest
//   buy   -> guards -> POST /shipments -> GET /rates/{id} -> cheapest (<= max_total) -> POST /labels/{id}
//            -> Best Buy OR23 (tracking) -> OR24 (ship). A failed Best Buy step is retried on the next run;
//            the label is never bought twice (Idempotency-Key per order + unique index + label_bought status).
// Usage (one-off): run ship_queue [--dry]
import { db } from "../db.js";
import { stallionSend, stallionGet, stallionConfigured } from "../lib/stallion.js";
import { getOrders, miraklGet, miraklSend } from "../lib/mirakl.js";
import { decideBuy, type BuyDecision } from "../lib/shipGate.js";
import { buildStallionShipment, pickCheapest, bbCarrier, type Rate, type ShipTo, type ShipLine, type ReturnAddress } from "../lib/shipping.js";

/** Never let one slow Best Buy / Stallion reply hold the queue: give up after ms and retry next minute. */
const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  p.catch(() => {});   // the loser of the race may reject later: never leave it unhandled (that crashed the worker)
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`TRANSIENT: ${what} took > ${ms / 1000}s`)), ms); })])
    .finally(() => clearTimeout(t));
};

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
  const [o] = (await withTimeout(getOrders([orderId]), 45_000, "Best Buy order lookup")) as any[];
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
async function markShipped(r: any, bbState?: string) {
  // External (Shopify) orders: nothing to tell Best Buy; fulfilment in Shopify is done separately.
  if (r.source && r.source !== "bestbuy") return void (await upd(r.id, { status: "shipped", error: null }));
  // Approved override buy on an order Best Buy no longer awaits (SHIPPED/RECEIVED/CLOSED): tracking only, like a reship.
  // bbState is known right after the buy; on a resume, read it from the Best Buy order table.
  const trackingOnly = r.reship || (r.override && (bbState
    ?? (await db().query(`SELECT status FROM public.orders WHERE order_id = $1`, [r.order_id])).rows[0]?.status ?? "SHIPPING") !== "SHIPPING");
  if (trackingOnly) {
    try {
      const body = bbCarrier({ service: r.service, service_name: r.service_name, carrier: r.carrier, total: Number(r.total) }, r.tracking_number, await bbCarriers());
      await miraklSend("PUT", `/orders/${encodeURIComponent(r.order_id)}/tracking`, body);
      await upd(r.id, { bb_tracking_sent: true, status: "shipped", error: null });
    } catch (e: any) {
      await upd(r.id, { status: "shipped", error: `new label bought; Best Buy refused the tracking update: ${String(e?.message ?? e).slice(0, 300)}` });
    }
    return;
  }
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

/** OR21: accept every open line of an order that is WAITING_ACCEPTANCE. */
async function acceptOrder(r: any, dry: boolean) {
  // Lines from the Best Buy order table first (order_item_id = Mirakl order_line_id); Mirakl OR11 only as fallback.
  const st = (await db().query(`SELECT status FROM public.orders WHERE order_id = $1`, [r.order_id])).rows[0]?.status;
  if (st && st !== "WAITING_ACCEPTANCE")
    return void (await upd(r.id, { status: "skipped", error: `Best Buy order is ${st}, not waiting for acceptance` }));
  let lines = (await db().query(`SELECT order_item_id::text AS id FROM public.order_items WHERE order_id = $1`, [r.order_id])).rows
    .map((l: any) => ({ id: l.id, accepted: true }));
  if (!lines.length) {
    const [o] = (await withTimeout(getOrders([r.order_id]), 45_000, "Best Buy order lookup")) as any[];
    if (!o) throw new Error(`Best Buy order ${r.order_id} not found`);
    if (o.order_state !== "WAITING_ACCEPTANCE")
      return void (await upd(r.id, { status: "skipped", error: `Best Buy order is ${o.order_state}, not waiting for acceptance` }));
    lines = (o.order_lines ?? []).filter((l: any) => l.order_line_state === "WAITING_ACCEPTANCE").map((l: any) => ({ id: l.order_line_id, accepted: true }));
  }
  if (!lines.length) return void (await upd(r.id, { status: "skipped", error: "no lines waiting for acceptance" }));
  if (dry) return void console.log("ship_queue dry: would accept", r.order_id, lines);
  await miraklSend("PUT", `/orders/${encodeURIComponent(r.order_id)}/accept`, { order_lines: lines });
  await upd(r.id, { status: "accepted", error: null });
  console.log(`ship_queue accepted ${r.order_id} (${lines.length} lines)`);
}

function trackingOf(x: any): string | null {
  return x?.tracking_number ?? x?.tracking_code ?? x?.shipment?.tracking_number ?? x?.shipment?.tracking_code ?? null;
}

/** Void a Stallion label (Davinder 2026-12-03): POST /shipments/{id}/void. Only when Davinder asks for that label. */
async function voidLabel(r: any, dry: boolean) {
  if (!r.stallion_shipment_id) return void (await upd(r.id, { status: "failed", error: "void needs stallion_shipment_id" }));
  if (dry) return void console.log("ship_queue dry: would void", r.stallion_shipment_id);
  const res = await stallionSend("POST", `/shipments/${r.stallion_shipment_id}/void`, {}, `ship-void-${r.stallion_shipment_id}`);
  await upd(r.id, { status: "voided", error: JSON.stringify(res?.data ?? res ?? {}).slice(0, 300) });
  console.log(`ship_queue voided shipment ${r.stallion_shipment_id} (${r.order_id})`);
}

/** Reads label / hold / stock-gate facts for one request and runs the pure buy guards. */
export async function buyDecisionFor(r: any, state: string, external: boolean): Promise<BuyDecision> {
  if (external) {
    const dup = await db().query(`SELECT 1 FROM finance.ship_requests WHERE order_id = $1 AND id <> $2 AND status IN ('label_bought','label_no_tracking','shipped')`, [r.order_id, r.id]);
    return decideBuy({ state, external: true, hasLabel: !!dup.rowCount });
  }
  const existing = r.reship ? { rowCount: 0 } : await db().query(
    `SELECT 1 FROM finance.shipping_labels WHERE bb_order_id = $1 AND NOT is_return
       AND tracking_number IS NOT NULL AND coalesce(raw->>'status', '') <> 'incomplete'   -- unpaid drafts don't count
     UNION ALL SELECT 1 FROM finance.ship_requests WHERE order_id = $1 AND id <> $2 AND status IN ('label_bought','label_no_tracking','shipped')`, [r.order_id, r.id]);
  const hold = (await db().query(`SELECT kind, reason FROM finance.order_holds WHERE order_id = $1 AND released_at IS NULL`, [r.order_id])).rows[0] ?? null;
  // Davinder 2026-11-29: no label until we have the goods: every line own stock (sku_landed_cost), or a confirmed
  // Amazon order ships to the LDAS warehouse. Amazon-direct orders never get a Stallion label.
  const gate = (await db().query(`
    SELECT
      bool_and(EXISTS (SELECT 1 FROM finance.sku_landed_cost c WHERE c.sku = l.sku)) AS all_own_stock,
      (SELECT count(*) FROM finance.order_links k WHERE k.bb_order_id = $1 AND k.status = 'confirmed') AS links,
      (SELECT count(*) FROM finance.order_links k JOIN finance.amazon_orders a USING (amazon_order_id)
        WHERE k.bb_order_id = $1 AND k.status = 'confirmed' AND a.ships_to_warehouse IS TRUE) AS to_warehouse,
      (SELECT count(*) FROM finance.order_links k JOIN finance.amazon_orders a USING (amazon_order_id)
        WHERE k.bb_order_id = $1 AND k.status = 'confirmed' AND a.ships_to_warehouse IS FALSE) AS direct
    FROM finance.v_order_lines l WHERE l.order_id = $1`, [r.order_id])).rows[0] ?? {};
  return decideBuy({ state, reship: !!r.reship, override: !!r.override, hasLabel: !!existing.rowCount, hold, gate });
}

async function processOne(r: any, dry: boolean) {
  if (r.action === "accept") return acceptOrder(r, dry);
  if (r.action === "void") return voidLabel(r, dry);
  // Resume: label already bought, Best Buy not done yet.
  if (r.status === "label_bought") { if (!dry) await markShipped(r); return; }
  // Resume: label paid but Stallion returned no tracking yet -> read it from the shipment, then mark shipped.
  if (r.status === "label_no_tracking") {
    if (dry || !r.stallion_shipment_id) return;
    const sh = await stallionGet(`/shipments/${r.stallion_shipment_id}`);
    const tn = trackingOf(sh?.data?.data ?? sh?.data ?? {});
    if (!tn) return; // try again next minute
    await upd(r.id, { status: "label_bought", tracking_number: tn, error: null });
    await markShipped({ ...r, status: "label_bought", tracking_number: tn });
    return;
  }

  const external = r.source && r.source !== "bestbuy";   // e.g. Shopify: address + lines come on the row
  // Cheap pre-check from the Best Buy order table: while payment/acceptance is pending, wait without calling Mirakl.
  if (r.action === "buy" && !external) {
    const pre = (await db().query(`SELECT status FROM public.orders WHERE order_id = $1`, [r.order_id])).rows[0]?.status;
    if (["WAITING_ACCEPTANCE", "WAITING_DEBIT", "WAITING_DEBIT_PAYMENT", "STAGING"].includes(pre)) {
      if (Date.now() - new Date(r.created_at).getTime() > 48 * 3600_000)
        return void (await upd(r.id, { status: "skipped", error: `still ${pre} after 2 days` }));
      return void (await upd(r.id, { error: `waiting: Best Buy order is ${pre}` }));
    }
  }
  const loaded = external
    ? { state: "SHIPPING", to: r.ship_to as ShipTo, lines: r.ship_lines as ShipLine[] }
    : await loadOrder(r.order_id);
  const { state, lines } = loaded;
  // Best Buy order with an approved address correction (e.g. carrier-suggested postal code, Davinder 2026-12-02):
  // ship_to on the row overrides only the fields it names.
  const to: ShipTo = !external && r.ship_to ? { ...loaded.to, ...r.ship_to } : loaded.to;
  if (external && (!to?.address1 || !to?.postal_code || !lines?.length)) throw new Error("external order is missing ship_to/ship_lines");
  // Stallion splits services by shipment type: "regular" (Canada Post, Intelcom, Whiz...) and "courier" (UPS, GLS,
  // Purolator...). Quote both and take the cheapest overall; the buy creates the shipment with the winning type.
  const ret = await returnAddress();
  const types = (process.env.STALLION_SHIP_TYPES ?? "regular,courier").split(",").map((t) => t.trim()).filter(Boolean);
  const quoted: (Rate & { type: string })[] = [];
  const typeErrors: string[] = [];
  for (const t of types) {
    try {
      const body = buildStallionShipment(r.order_id, to, lines, ret, t).shipments[0];
      quoted.push(...ratesOf(await stallionSend("POST", "/rates", body)).map((x) => ({ ...x, type: t })));
    } catch (e: any) { typeErrors.push(`${t}: ${String(e?.message ?? e).slice(0, 200)}`); }
  }
  const best = (r.service_pref
    ? quoted.find((x) => x.service === r.service_pref) ?? null
    : pickCheapest(quoted)) as (Rate & { type: string }) | null;
  if (!best && r.service_pref && r.action === "buy")
    return void (await upd(r.id, { status: "needs_approval", rates: quoted, error: `service ${r.service_pref} not offered for this address` }));
  if (!best) throw new Error(`no trackable rates returned. ${typeErrors.join(" | ")}`);
  const shipment = buildStallionShipment(r.order_id, to, lines, ret, best.type);

  if (r.action === "quote") {
    // Tell whoever asked for the quote whether a plain buy would go through (Davinder 2026-12-09: quote, show the
    // cost, buy on his yes; a blocked order needs override=true on the buy).
    let check = "";
    try {
      const d = await buyDecisionFor({ ...r, override: false }, state, !!external);
      check = d.verdict === "go" ? "buy check: OK" : `buy check: ${d.verdict === "block" ? "BLOCKED" : d.verdict === "skip" ? "SKIP" : "WAIT"} - ${d.reason}`;
    } catch (e: any) { check = `buy check failed: ${String(e?.message ?? e).slice(0, 150)}`; }
    await upd(r.id, { status: "quoted", rates: quoted, service: best.service, service_name: best.service_name ?? null, carrier: best.carrier ?? null, total: best.total, error: [check, ...typeErrors].join(" | ") });
    console.log(`ship_queue quote ${r.order_id}: ${best.service_name ?? best.service} $${best.total} (${quoted.length} rates, ${best.type})`);
    return;
  }

  // ---- buy guards (src/lib/shipGate.ts) ----
  const decision = await buyDecisionFor(r, state, !!external);
  if (decision.verdict === "wait") {
    // Not ready yet (just accepted / payment being debited): keep it pending and try again next minute, for up to 2 days.
    if (Date.now() - new Date(r.created_at).getTime() > 48 * 3600_000)
      return void (await upd(r.id, { status: "skipped", error: `still ${state} after 2 days` }));
    return void (await upd(r.id, { error: decision.reason }));
  }
  if (decision.verdict !== "go") return void (await upd(r.id, { status: decision.verdict === "skip" ? "skipped" : "blocked", error: decision.reason }));
  if (decision.note) console.log(`ship_queue ${r.order_id}: ${decision.note}`);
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
  const pick = rates.find((x) => x.service === best.service) ?? pickCheapest(rates);
  if (!pick) throw new Error("no trackable rates returned for the created shipment");
  await upd(r.id, { rates, service: pick.service, service_name: pick.service_name ?? null, carrier: pick.carrier ?? null, total: pick.total });
  if (pick.total > Number(r.max_total))
    return void (await upd(r.id, { status: "needs_approval", error: `cheapest is $${pick.total}, above the $${r.max_total} limit` }));

  // Idempotency key per request row: retries of one row never double-buy; a NEW row (manual retry after e.g. a 402
  // "insufficient credits") gets a fresh key so Stallion doesn't replay the cached failure. Duplicate labels across
  // rows are blocked by the existing-label guard above.
  const body = await stallionSend("POST", `/labels/${sid}`, { service: pick.service, label_format: "pdf" }, `ship-label-${r.order_id}-${r.id}`);
  const label = body?.data?.data ?? body?.data ?? {};
  const tracking = trackingOf(label);
  if (!tracking) {
    // Paid, but no tracking yet: never 'failed' (that would invite a second purchase). The resume step polls the shipment.
    await upd(r.id, { status: "label_no_tracking", label_url: label.label_url ?? null, total: pick.total, error: `label bought, waiting for tracking (ship_code ${label.ship_code ?? "?"})` });
    return;
  }
  await upd(r.id, { status: "label_bought", tracking_number: tracking, label_url: label.label_url ?? null, total: Number(label.rate?.total ?? pick.total), error: null });
  console.log(`ship_queue bought ${r.order_id}: ${pick.service_name ?? pick.service} $${label.rate?.total ?? pick.total} ${tracking}`);

  await markShipped({ ...r, status: "label_bought", tracking_number: tracking, service: pick.service, service_name: pick.service_name, carrier: pick.carrier, total: pick.total }, state);
}

/** Auto-accept (Davinder 2026-11-29): every order WAITING_ACCEPTANCE on Best Buy gets an 'accept' request.
 *  Toggle: finance.app_settings key 'auto_accept' = true/false. */
async function queueAutoAccepts() {
  const on = (await db().query(`SELECT value FROM finance.app_settings WHERE key = 'auto_accept'`)).rows[0]?.value;
  if (on !== true && on !== "true") return;
  // Source: the Best Buy order table only (synced within ~1 min). Every freeze on 2026-11-29 involved a Mirakl
  // read here, so auto-accept makes no Mirakl read; OR21 (accept) is the only Best Buy call.
  const ids = new Set<string>();
  const errors: string[] = [];
  let api = 0, table = 0;
  try {
    const rows = (await db().query(`SELECT order_id FROM public.orders WHERE status = 'WAITING_ACCEPTANCE'`)).rows;
    for (const r of rows) { ids.add(r.order_id); table++; }
  } catch (e: any) { errors.push(`public.orders: ${String(e?.message ?? e).slice(0, 150)}`); }
  for (const id of ids) {
    // $1::varchar in both places: an untyped $1 here raised "inconsistent types deduced for parameter $1" whenever an
    // order was actually waiting, so auto-accept silently never queued anything (bug found 2026-11-29 21:13).
    await db().query(`INSERT INTO finance.ship_requests (order_id, action, requested_by)
      SELECT $1::varchar, 'accept', 'auto' WHERE NOT EXISTS (SELECT 1 FROM finance.ship_requests
        WHERE order_id = $1::varchar AND action = 'accept' AND (status IN ('pending','accepted') OR created_at > now() - interval '10 minutes'))`, [id]);
  }
  await db().query(`INSERT INTO finance.sync_state (source, cursor, last_run, last_error) VALUES ('auto_accept', $1, now(), $2)
    ON CONFLICT (source) DO UPDATE SET cursor = EXCLUDED.cursor, last_run = now(), last_error = EXCLUDED.last_error`,
    [`seen ${ids.size} (api ${api}, table ${table}) ${[...ids].join(",")}`.slice(0, 250), errors.join(" | ") || null]);
}

export async function run(args: string[]) {
  const dry = args.includes("--dry");
  try { await queueAutoAccepts(); } catch (e: any) {
    const msg = String(e?.message ?? e);
    console.error(`ship_queue auto-accept failed: ${msg}`);
    await db().query(`INSERT INTO finance.sync_state (source, cursor, last_run, last_error) VALUES ('auto_accept', 'error', now(), $1)
      ON CONFLICT (source) DO UPDATE SET last_run = now(), last_error = EXCLUDED.last_error`, [msg]).catch(() => {});
  }
  if (!stallionConfigured()) { console.log("ship_queue: STALLION_API_TOKEN not set"); return; }
  // On-demand drop-off check: set app_settings 'label_watch_now' = true (or a JSON array of tracking numbers).
  try {
    const now = (await db().query(`DELETE FROM finance.app_settings WHERE key = 'label_watch_now' RETURNING value`)).rows[0]?.value;
    if (now) {
      const { run: watch } = await import("./label_watch.js");
      await watch(Array.isArray(now) ? ["--only", now.join(",")] : []);
    }
  } catch (e: any) { console.error(`ship_queue label_watch_now failed: ${String(e?.message ?? e)}`); }
  const rows = (await db().query(`SELECT * FROM finance.ship_requests WHERE status IN ('pending','label_bought','label_no_tracking') ORDER BY id LIMIT 20`)).rows;
  for (const r of rows) {
    try { await processOne(r, dry); }
    catch (e: any) {
      const msg = String(e?.message ?? e);
      console.error(`ship_queue ${r.order_id} failed: ${msg}`);
      // A failure after the label was bought stays 'label_bought' so only the Best Buy step is retried.
      const transient = /TRANSIENT|429|timeout|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg);
      await upd(r.id, transient || ["label_bought", "label_no_tracking"].includes(r.status) || ["label_bought", "label_no_tracking"].includes((await db().query("SELECT status FROM finance.ship_requests WHERE id=$1", [r.id])).rows[0]?.status)
        ? { error: msg } : { status: "failed", error: msg });
    }
  }
}
