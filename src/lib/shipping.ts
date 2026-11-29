// Shipping rules (Davinder 2026-11-29), pure + unit-tested:
//  - every parcel: 200 g, 6 x 4 x 6 in, Parcel, Stallion protection on
//  - declared value $79.99 per parcel (keeps Stallion protection at $0.59)
//  - always buy the cheapest trackable label
//  - Best Buy gets the tracking number and the order is marked shipped

export const PARCEL = { weight: 200, weight_unit: "g", length: 6, width: 4, height: 6, size_unit: "in" } as const;
export const DECLARED_VALUE = 79.99;

export interface ShipTo {
  name: string; address1: string; address2?: string | null; city: string; province_code: string;
  postal_code: string; country_code: string; phone?: string | null; email?: string | null;
}
export interface ShipLine { sku: string | null; title: string; quantity: number }
export interface ReturnAddress {
  name: string; company?: string | null; address1: string; address2?: string | null; city: string; province_code: string;
  postal_code: string; country_code: string; phone: string; email: string;
}

const COLOURS = ["rose gold", "space grey", "space gray", "navy blue", "sky blue", "light blue", "dark blue", "black", "white",
  "purple", "pink", "blue", "green", "red", "grey", "gray", "silver", "gold", "beige", "brown", "orange", "yellow", "navy",
  "teal", "khaki", "lavender", "mint", "cream", "clear", "transparent"];

/** Colour named in a product title, preferring one in brackets ("... (Purple) - FREE SHIPPING"). */
export function colourOf(title: string): string | null {
  const t = title.toLowerCase();
  const bracket = [...t.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]!).join(" ");
  for (const src of [bracket, t]) {
    const hit = COLOURS.find((c) => new RegExp(`\\b${c}\\b`).test(src));
    if (hit) return hit.toUpperCase();
  }
  return null;
}

/** Packing-team friendly description: COLOUR first, then SKU, then the short title (Davinder 2026-11-29). */
export function packDescription(l: ShipLine): string {
  const short = (l.title || "").replace(/\s*-\s*FREE SHIPPING\s*$/i, "").trim();
  return [colourOf(short), l.sku, short].filter(Boolean).join(" | ").slice(0, 190);
}

/** Split the $79.99 declared value across the units so the parcel total never exceeds $79.99. */
export function itemValues(lines: ShipLine[], total = DECLARED_VALUE) {
  const units = lines.reduce((s, l) => s + Math.max(1, l.quantity), 0) || 1;
  const per = Math.floor(Math.round(total * 100) / units) / 100;   // cents first: avoids 79.98 float drift
  return lines.map((l) => ({
    title: packDescription(l) || l.sku || "Item", sku: l.sku, quantity: Math.max(1, l.quantity),
    value: per, currency: "CAD", country_of_origin: "CN",
  }));
}

/** Davinder 2026-11-29: if the customer gave a PO Box, ship to the PO Box (rural "B32710 Hwy 12 PO Box 536" fails
 *  Canada Post's house-number check). Returns the address unchanged when there is no PO Box. */
export function poBoxAddress(to: ShipTo): ShipTo {
  const all = [to.address1, to.address2].filter(Boolean).join(" ");
  const m = all.match(/\b(?:P\.?\s*O\.?\s*BOX|POST\s+OFFICE\s+BOX|BOX)\s*#?\s*(\d+)\b/i);
  if (!m || !/\bP\.?\s*O\.?\b|POST\s+OFFICE/i.test(all)) return to;
  return { ...to, address1: `PO BOX ${m[1]}`, address2: null };
}

export function buildStallionShipment(orderId: string, to: ShipTo, lines: ShipLine[], ret: ReturnAddress, type = "courier") {
  to = poBoxAddress(to);
  return {
    shipments: [{
      type,
      order_id: orderId,
      to_address: {
        name: to.name.slice(0, 60), address1: to.address1, address2: to.address2 || null, city: to.city,
        province_code: to.province_code.toUpperCase(), postal_code: to.postal_code.replace(/\s+/g, "").toUpperCase(),
        country_code: (to.country_code || "CA").toUpperCase(), phone: to.phone || ret.phone, email: to.email || ret.email, is_residential: true,
      },
      return_address: { ...ret },
      packages: [{ ...PARCEL, package_contents: lines.map((l) => `${colourOf(l.title) ?? ""} ${l.sku ?? ""} x${l.quantity}`.trim()).join(", ").slice(0, 190) }],
      package_type: "Parcel",
      insured: true,
      signature_confirmation: false,
      items: itemValues(lines),
    }],
  };
}

export interface Rate { service: string; service_name?: string; carrier?: string; total: number; estimated_delivery_days?: string | number; trackable?: boolean }

/** Cheapest trackable rate; ties go to the faster one. */
export function pickCheapest(rates: Rate[]): Rate | null {
  const ok = rates.filter((r) => r.trackable !== false && Number.isFinite(Number(r.total)));
  if (!ok.length) return null;
  const days = (r: Rate) => Number(String(r.estimated_delivery_days ?? 99).split("-").pop());
  return [...ok].sort((a, b) => Number(a.total) - Number(b.total) || days(a) - days(b))[0]!;
}

/** Map a Stallion carrier to Best Buy's carrier list; fall back to name + Stallion tracking URL. */
export function bbCarrier(rate: Rate, tracking: string, bbCarriers: { code: string; label: string }[]) {
  const name = `${rate.carrier ?? ""} ${rate.service_name ?? rate.service ?? ""}`.toLowerCase();
  const keys = ["intelcom", "canada post", "purolator", "ups", "fedex", "dhl", "canpar", "loomis", "whiz", "swish", "fleet optics", "ics"];
  const key = keys.find((k) => name.includes(k));
  const match = key ? bbCarriers.find((c) => c.label.toLowerCase().includes(key)) : undefined;
  if (match) return { carrier_code: match.code, tracking_number: tracking };
  const label = key ? key.replace(/\b\w/g, (c) => c.toUpperCase()) : (rate.carrier ?? "Stallion Express");
  return { carrier_name: label, carrier_url: `https://ship.stallion.ca/tracking/${tracking}`, tracking_number: tracking };
}
