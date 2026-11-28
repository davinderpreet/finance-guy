// Minimal Gmail API client (read-only). OAuth refresh-token flow; no SDK needed.
import { db } from "../db.js";

let token: { value: string; exp: number } | null = null;

/** Refresh token: env var wins; otherwise the one saved by the "Connect Gmail" page. */
async function refreshToken(): Promise<string | null> {
  if (process.env.GMAIL_REFRESH_TOKEN) return process.env.GMAIL_REFRESH_TOKEN;
  const r = await db().query("SELECT value FROM finance.app_secrets WHERE key='gmail_refresh_token'");
  return r.rows[0]?.value ?? null;
}

export async function gmailConfigured() {
  return !!(process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET && (await refreshToken()));
}

async function accessToken(): Promise<string> {
  if (token && Date.now() < token.exp - 60_000) return token.value;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GMAIL_CLIENT_ID!.trim(), client_secret: process.env.GMAIL_CLIENT_SECRET!.trim(),
      refresh_token: (await refreshToken())!, grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Gmail token refresh ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j: any = await res.json();
  token = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return token.value;
}

async function api(path: string, params: Record<string, string> = {}): Promise<any> {
  const qs = new URLSearchParams(params);
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}?${qs}`, {
      headers: { Authorization: `Bearer ${await accessToken()}` }, signal: AbortSignal.timeout(60_000),
    });
    if ((res.status === 429 || res.status >= 500) && attempt <= 4) { await new Promise((r) => setTimeout(r, 2000 * attempt)); continue; }
    if (!res.ok) throw new Error(`Gmail ${path} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
}

export async function* searchMessageIds(q: string): AsyncGenerator<string> {
  let pageToken: string | undefined;
  do {
    const page = await api("messages", { q, maxResults: "500", ...(pageToken ? { pageToken } : {}) });
    for (const m of page.messages ?? []) yield m.id as string;
    pageToken = page.nextPageToken;
  } while (pageToken);
}

export interface Mail { id: string; from: string; subject: string; date: Date; text: string }

export async function getMessage(id: string): Promise<Mail> {
  const m = await api(`messages/${id}`, { format: "full" });
  const headers: Record<string, string> = {};
  for (const h of m.payload?.headers ?? []) headers[h.name.toLowerCase()] = h.value;
  const plain: string[] = [], html: string[] = [];
  const walk = (p: any) => {
    if (p.body?.data) {
      const s = Buffer.from(p.body.data, "base64url").toString("utf8");
      if (p.mimeType === "text/plain") plain.push(s); else if (p.mimeType === "text/html") html.push(s);
    }
    (p.parts ?? []).forEach(walk);
  };
  walk(m.payload ?? {});
  return {
    id, from: headers["from"] ?? "", subject: headers["subject"] ?? "",
    date: new Date(Number(m.internalDate)),
    text: plain.length ? plain.join("\n") : htmlToText(html.join("\n")),
  };
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<li[^>]*>/gi, "\n* ")
    .replace(/<(br|\/p|\/div|\/tr|\/td|\/li|\/h\d|\/table)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
}
