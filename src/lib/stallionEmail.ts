// Stallion Express notification emails (hello@stallionexpress.ca) -> case events for the Stallion Desk.
// Formats verified on real emails (Aug–Dec 2026). Pure functions, unit-tested.

export type CaseKind = "claim" | "return_pickup" | "storage_fee" | "postage_expiring" | "ops_issue";
export interface StallionCaseEvent {
  kind: CaseKind;
  ref: string;               // ship code (261102E05F) or return id (114069_SE261118YEQI)
  tracking: string | null;   // tracking inside a return id (SE261118YEQI / SWBFED247303)
  status: string;            // claim: approved|denied|<as written>; return: ready|reminder|storage_fees; postage: expiring; ops: <issue>
  due_days: number | null;   // days left in the email (pickup / postage), when stated
  detail: string;            // one line for humans
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const trackingOf = (returnId: string) => returnId.includes("_") ? returnId.split("_").pop()!.toUpperCase() : null;
const returnIds = (text: string) => [...new Set((text.match(/\b\d{4,7}_[A-Z0-9]{8,20}\b/gi) ?? []).map((x) => x.toUpperCase()))];

/** Returns [] for emails the desk doesn't track (credit receipts, sign-in codes, agreements). */
export function parseStallionEmail(subject: string, text: string): StallionCaseEvent[] {
  const s = subject.trim(), t = text ?? "";

  // "Claim Status Update - 261102E05F" / "...claim for shipment ID 261102E05F has been updated to Approved."
  let m = s.match(/Claim Status Update\s*-\s*([A-Z0-9]+)/i);
  if (m) {
    const st = t.match(/updated to\s+([A-Za-z ]+?)[.\n]/i)?.[1]?.trim() ?? "updated";
    return [{ kind: "claim", ref: m[1]!.toUpperCase(), tracking: null, status: st.toLowerCase(), due_days: null,
              detail: `Claim ${m[1]} → ${st}` }];
  }

  // "Postage Expiring": "You have 3 days left to use or void the postage on 1 shipment ... Reference: 261111IFDX"
  if (/Postage Expiring/i.test(s)) {
    const days = Number(t.match(/You have (\d+) days? left/i)?.[1] ?? NaN);
    const refs = [...new Set((t.match(/search=([A-Z0-9]{8,12})/gi) ?? []).map((x) => x.split("=")[1]!.toUpperCase()))];
    const fromText = t.match(/Reference:\*?\s*\[?([A-Z0-9]{8,12})/i)?.[1]?.toUpperCase();
    const all = refs.length ? refs : fromText ? [fromText] : [];
    return all.map((ref) => ({ kind: "postage_expiring" as const, ref, tracking: null, status: "expiring",
      due_days: Number.isFinite(days) ? days : 3, detail: `Postage on ${ref} expires in ${Number.isFinite(days) ? days : 3} days: use or void` }));
  }

  // "Your Return Shipments are Ready for Pickup" (arrived at a branch, PDF attached) / "Return Ready for Pickup" (reminder: N days left)
  if (/Return Shipments are Ready for Pickup|Return Ready for Pickup/i.test(s)) {
    const reminder = /Return Ready for Pickup/i.test(s) && !/Shipments/i.test(s);
    const days = Number(t.match(/You still have (\d+) days? left/i)?.[1] ?? NaN);
    const branch = t.match(/arrived at our ([A-Za-z .'-]+?) branch/i)?.[1];
    return returnIds(t).map((ref) => ({ kind: "return_pickup" as const, ref, tracking: trackingOf(ref),
      status: reminder ? "reminder" : "ready", due_days: Number.isFinite(days) ? days : reminder ? null : 10,
      detail: reminder ? `Return ${ref} still not picked up: ${Number.isFinite(days) ? days + " days left before storage fees" : "storage fees soon"}`
                       : `Return ${ref} ready for pickup${branch ? ` at ${branch}` : ""}` }));
  }

  // "End of Free Storage": "Your free storage for the following returns: 114069_SE2608045CD5 has expired."
  if (/End of Free Storage/i.test(s)) {
    return returnIds(t).map((ref) => ({ kind: "storage_fee" as const, ref, tracking: trackingOf(ref), status: "storage_fees",
      due_days: 0, detail: `Return ${ref}: free storage over, fees charging daily` }));
  }

  // "Ops Issues Reported - October 14, 2026": "**Void Request - 261009MR3S** This will be sent back to your home branch for pickup."
  if (/Ops Issues Reported/i.test(s)) {
    const out: StallionCaseEvent[] = [];
    const re = /\*{0,2}([A-Za-z][A-Za-z /]+?)\s*-\s*([A-Z0-9]{8,12})\*{0,2}\s*([^\n*]*)/g;
    for (const x of t.matchAll(re)) {
      const issue = clean(x[1]!);
      if (/^(Ops Issues Reported|View Notifications)$/i.test(issue)) continue;
      out.push({ kind: "ops_issue", ref: x[2]!.toUpperCase(), tracking: null, status: issue.toLowerCase(), due_days: null,
                 detail: clean(`${issue} ${x[2]}: ${x[3] ?? ""}`).slice(0, 300) });
    }
    return out;
  }
  return [];
}
