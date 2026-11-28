// Tiny HTTP server: health check + one-click "Connect Gmail" OAuth flow (no OAuth Playground needed).
// The refresh token is stored in finance.app_secrets, only if the approving account is GMAIL_ALLOWED_EMAIL.
import http from "node:http";
import crypto from "node:crypto";
import { db } from "./db.js";
import { googleClient } from "./lib/googleClient.js";

const ALLOWED = (process.env.GMAIL_ALLOWED_EMAIL ?? "davinderpreet3@gmail.com").toLowerCase();
const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const states = new Map<string, number>();
const clientId = () => googleClient().id;
const clientSecret = () => googleClient().secret;
function idFingerprint() {
  const id = clientId();
  if (!id) return "missing";
  const okShape = /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id);
  return `${id.slice(0, 17)}…${id.slice(-30)} (${id.length} chars${okShape ? ", looks valid" : ", ⚠ does NOT look like a Google client ID"})`;
}

function baseUrl() {
  const d = process.env.PUBLIC_URL ?? (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "");
  return d.replace(/\/+$/, "");
}
const redirectUri = () => `${baseUrl()}/oauth/gmail/callback`;

function page(res: http.ServerResponse, status: number, title: string, body: string) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font:16px system-ui;max-width:560px;margin:48px auto;padding:0 16px;line-height:1.5"><h2>${title}</h2>${body}</body>`);
}

export function startWeb() {
  const port = Number(process.env.PORT ?? 8080);
  http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    try {
      if (url.pathname === "/health") { res.writeHead(200); res.end("ok"); return; }

      if (url.pathname === "/" || url.pathname === "/oauth/gmail") {
        const has = (await db().query("SELECT meta, updated_at FROM finance.app_secrets WHERE key='gmail_refresh_token'")).rows[0];
        const ok = !!clientId() && !!clientSecret();
        page(res, 200, "Finance Guy",
          `<p style="color:#555;font-size:14px">Client ID in use: <code>${idFingerprint()}</code> · secret ${clientSecret() ? `set (${clientSecret().length} chars)` : "missing"}</p><p>Gmail: <b>${has ? `connected as ${has.meta?.email} (${new Date(has.updated_at).toLocaleString("en-CA")})` : "not connected"}</b></p>` +
          (ok ? `<p><a href="/oauth/gmail/start" style="display:inline-block;padding:10px 16px;background:#1a73e8;color:#fff;border-radius:6px;text-decoration:none">${has ? "Reconnect" : "Connect"} Gmail (read-only)</a></p>
                 <p style="color:#555">Sign in as <b>${ALLOWED}</b>. If Google says the app isn't verified, click <i>Advanced → Go to …</i> — it's your own app.</p>`
              : `<p>Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in Railway first.</p>`));
        return;
      }

      if (url.pathname === "/oauth/gmail/start") {
        const state = crypto.randomBytes(16).toString("hex");
        states.set(state, Date.now());
        const q = new URLSearchParams({
          client_id: clientId(), redirect_uri: redirectUri(), response_type: "code", scope: SCOPE,
          access_type: "offline", prompt: "consent", include_granted_scopes: "true", login_hint: ALLOWED, state,
        });
        res.writeHead(302, { Location: `https://accounts.google.com/o/oauth2/v2/auth?${q}` });
        res.end();
        return;
      }

      if (url.pathname === "/oauth/gmail/callback") {
        const state = url.searchParams.get("state") ?? "";
        const t = states.get(state);
        states.delete(state);
        if (!t || Date.now() - t > 15 * 60_000) return page(res, 400, "Link expired", `<p><a href="/oauth/gmail">Start again</a></p>`);
        if (url.searchParams.get("error")) return page(res, 400, "Not connected", `<p>${url.searchParams.get("error")}</p>`);
        const tok = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code: url.searchParams.get("code") ?? "", client_id: clientId(),
            client_secret: clientSecret(), redirect_uri: redirectUri(), grant_type: "authorization_code",
          }),
        }).then((r) => r.json() as Promise<any>);
        if (!tok.refresh_token) return page(res, 400, "Not connected", `<p>Google didn't return a refresh token (${tok.error ?? "unknown"}). <a href="/oauth/gmail">Try again</a></p>`);
        const prof: any = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
          headers: { Authorization: `Bearer ${tok.access_token}` },
        }).then((r) => r.json());
        const email = String(prof.emailAddress ?? "").toLowerCase();
        if (email !== ALLOWED) return page(res, 403, "Wrong account", `<p>Signed in as ${email}. Please use <b>${ALLOWED}</b>. <a href="/oauth/gmail">Try again</a></p>`);
        await db().query(
          `INSERT INTO finance.app_secrets (key, value, meta, updated_at) VALUES ('gmail_refresh_token', $1, $2, now())
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, meta=EXCLUDED.meta, updated_at=now()`,
          [tok.refresh_token, JSON.stringify({ email, scope: tok.scope })]);
        console.log(`gmail connected as ${email}`);
        return page(res, 200, "Gmail connected ✓", `<p>Finance Guy can now read Amazon order emails for <b>${email}</b> (read-only). You can close this tab.</p>`);
      }

      res.writeHead(404); res.end("not found");
    } catch (e: any) {
      console.error("web error:", e?.message ?? e);
      page(res, 500, "Error", `<p>${String(e?.message ?? e).replace(/[<>&]/g, "")}</p>`);
    }
  }).listen(port, () => console.log(`web on :${port} public=${baseUrl() || "(no public domain yet)"}`));
}
