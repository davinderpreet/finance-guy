// Minimal Gmail API client (read-only). OAuth refresh-token flow; no SDK needed.
import { db } from "../db.js";
import { googleClient } from "./googleClient.js";

let token: { value: string; exp: number } | null = null;

/** Refresh token: env var wins; otherwise the one saved by the "Connect Gmail" page. */
async function refreshToken(): Promise<string | null> {
  if (process.env.GMAIL_REFRESH_TOKEN) return process.env.GMAIL_REFRESH_TOKEN;
  const r = await db().query("SELECT value FROM finance.app_secrets WHERE key='gmail_refresh_token'");
  return r.rows[0]?.value ?? null;
}

export async function gmailConfigured() {
  return !!(googleClient().id && googleClient().secret && (await refreshToken()));
}

async function accessToken(): Promise<string> {
  if (token && Date.now() < token.exp - 60_000) return token.value;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: googleClient().id, client_secret: googleClient().secret,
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
    if (res.status === 429 || res.status >= 500 || res.status === 403) {
      const body = await res.text();
      const rateLimited = res.status !== 403 || /quota|rate ?limit|userRateLimitExceeded/i.test(body);
      if (rateLimited && attempt <= 6) { await new Promise((r) => setTimeout(r, Math.min(60_000, 5_000 * 2 ** (attempt - 1)))); continue; }
      throw new Error(`Gmail ${path} ${res.status}: ${body.slice(0, 200)}`);
    }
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

/** Build an RFC 2822 HTML message (UTF-8). Pure, unit-tested. */
export function buildMime(to: string, subject: string, html: string): string {
  const enc = (s: string) => `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
  return [
    `To: ${to}`,
    `Subject: ${enc(subject)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(html, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n"),
  ].join("\r\n");
}

/** Create a Gmail DRAFT (never sends). Needs gmail.modify or gmail.compose scope. Returns the draft id. */
export async function createDraft(to: string, subject: string, html: string): Promise<string> {
  const raw = Buffer.from(buildMime(to, subject, html), "utf8").toString("base64url");
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
    method: "POST",
    headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message: { raw } }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Gmail drafts.create ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return ((await res.json()) as any).id as string;
}
