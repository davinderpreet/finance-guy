// Google OAuth client credentials. Accepts plain values, the downloaded client JSON, or a JSON
// that got split/truncated across the two variables: client_id / client_secret are pulled out by pattern.
const ID_RE = /\d{6,}-[a-z0-9]+\.apps\.googleusercontent\.com/;
const SECRET_RE = /"client_secret"\s*:\s*"([^"]+)"/;

export function googleClient() {
  const rawId = (process.env.GMAIL_CLIENT_ID ?? "").trim();
  const rawSecret = (process.env.GMAIL_CLIENT_SECRET ?? "").trim();
  const all = `${rawId}\n${rawSecret}`;
  const id = all.match(ID_RE)?.[0] ?? "";
  const secret = all.match(SECRET_RE)?.[1] ?? (rawSecret && !rawSecret.includes("{") && !rawSecret.includes('"') ? rawSecret : "");
  return { id, secret };
}
