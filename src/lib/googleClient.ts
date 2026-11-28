// Google OAuth client credentials. Accepts plain values OR the downloaded client JSON
// ({"web":{"client_id":...,"client_secret":...}}) pasted into either variable.
function fromJson(raw: string | undefined): { id?: string; secret?: string } {
  const s = (raw ?? "").trim();
  if (!s.startsWith("{")) return {};
  try {
    const j = JSON.parse(s);
    const c = j.web ?? j.installed ?? j;
    return { id: c.client_id, secret: c.client_secret };
  } catch { return {}; }
}
export function googleClient() {
  const a = fromJson(process.env.GMAIL_CLIENT_ID), b = fromJson(process.env.GMAIL_CLIENT_SECRET);
  const plainId = (process.env.GMAIL_CLIENT_ID ?? "").trim();
  const plainSecret = (process.env.GMAIL_CLIENT_SECRET ?? "").trim();
  return {
    id: a.id ?? b.id ?? (plainId.startsWith("{") ? "" : plainId),
    secret: a.secret ?? b.secret ?? (plainSecret.startsWith("{") ? "" : plainSecret),
  };
}
