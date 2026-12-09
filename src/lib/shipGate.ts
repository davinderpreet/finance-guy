// Buy guards for finance.ship_requests, as one pure function (tested in test/ship_gate.test.ts).
// Davinder 2026-12-09: "if I ask Order Manager to create a label he should be able to get it" -> a buy with
// override=true (Davinder approved that exact order after seeing the quote) passes the stock / landed-cost gate and an
// 'amazon' hold, and also works when Best Buy already shows the order SHIPPED, RECEIVED or CLOSED (label only; Best Buy
// gets the tracking if it accepts it). What override never passes: a 'hold' (release it first), a second label on the
// same order (use reship), a cancelled/refused order, or the max_total price cap.

export type GateRow = { all_own_stock?: boolean | null; links?: number | string | null; to_warehouse?: number | string | null; direct?: number | string | null };
export type BuyInput = {
  state: string;                      // Best Buy order_state (Mirakl OR11)
  reship?: boolean;
  override?: boolean;
  external?: boolean;                 // Shopify etc.: no Best Buy guards
  hasLabel: boolean;                  // order already has an outbound Stallion label (or a bought request)
  hold?: { kind: string; reason?: string | null } | null;
  gate?: GateRow | null;              // stock gate counts (see ship_queue)
};
export type BuyDecision =
  | { verdict: "wait"; reason: string }
  | { verdict: "skip" | "block"; reason: string }
  | { verdict: "go"; bb: "ship" | "tracking_only" | "none"; note?: string };

export const WAITING_STATES = ["WAITING_ACCEPTANCE", "WAITING_DEBIT", "WAITING_DEBIT_PAYMENT", "STAGING"];
/** States an approved (override) buy may label even though Best Buy no longer awaits shipment. */
export const OVERRIDE_STATES = ["SHIPPING", "SHIPPED", "RECEIVED", "CLOSED"];

/** Why the stock gate blocks a buy, or null when it passes (Davinder 2026-11-29). */
export function stockGateReason(gate: GateRow | null | undefined, holdKind?: string | null): string | null {
  const g = gate ?? {};
  const direct = Number(g.direct ?? 0), toWh = Number(g.to_warehouse ?? 0), links = Number(g.links ?? 0);
  if (direct > 0 && toWh === 0) return "Amazon ships this order directly to the customer: no Stallion label";
  if ((g.all_own_stock && holdKind !== "amazon") || toWh > 0) return null;
  if (links > 0) return "Amazon order is linked but not shipping to the warehouse";
  return "not own stock and no Amazon order placed/linked yet";
}

export function decideBuy(i: BuyInput): BuyDecision {
  if (i.external) return i.hasLabel ? { verdict: "skip", reason: "order already has a Stallion label" } : { verdict: "go", bb: "none" };
  if (WAITING_STATES.includes(i.state)) return { verdict: "wait", reason: `waiting: Best Buy order is ${i.state}` };

  const okStates = i.reship ? ["SHIPPED", "RECEIVED", "SHIPPING"] : i.override ? OVERRIDE_STATES : ["SHIPPING"];
  if (!okStates.includes(i.state)) {
    const hint = !OVERRIDE_STATES.includes(i.state) ? ""
      : i.hasLabel ? " and already has a Stallion label (a second one only as reship=true)"
      : !i.override ? " (Davinder can approve this one with override=true)" : "";
    return { verdict: "skip", reason: `Best Buy order is ${i.state}, not awaiting shipment${hint}` };
  }
  if (i.reship) return { verdict: "go", bb: "tracking_only" };

  if (i.hasLabel) return { verdict: "skip", reason: "order already has a Stallion label (a second one only as reship=true)" };
  if (i.hold?.kind === "hold") return { verdict: "block", reason: `on hold: ${i.hold.reason ?? "held by Davinder"} (release the hold first)` };
  const gateReason = stockGateReason(i.gate, i.hold?.kind);
  if (gateReason && !i.override) return { verdict: "block", reason: `${gateReason} (Davinder can approve this one with override=true)` };

  const notes: string[] = [];
  if (gateReason) notes.push(`override: ${gateReason}`);
  if (i.override && i.hold?.kind === "amazon") notes.push("override: amazon hold");
  if (i.state !== "SHIPPING") notes.push(`override: Best Buy order is ${i.state}, label only (tracking sent if Best Buy accepts it)`);
  return { verdict: "go", bb: i.state === "SHIPPING" ? "ship" : "tracking_only", ...(notes.length ? { note: notes.join("; ") } : {}) };
}
