// Minimal Telegram Bot API client (no dependency). Token: env TELEGRAM_BOT_TOKEN.
const token = () => process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
export const telegramEnabled = () => !!token();

export async function tg<T = any>(method: string, body: Record<string, unknown> = {}, timeoutMs = 40_000): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal,
    });
    const j: any = await res.json().catch(() => ({}));
    if (!j.ok) throw new Error(`telegram ${method}: ${res.status} ${j.description ?? ""}`.trim());
    return j.result as T;
  } finally {
    clearTimeout(t);
  }
}

// Telegram caps a message at 4096 chars: split on line breaks.
export function chunks(text: string, max = 3900): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if ((cur + "\n" + line).length > max && cur) { out.push(cur); cur = ""; }
    cur = cur ? cur + "\n" + line : line;
    while (cur.length > max) { out.push(cur.slice(0, max)); cur = cur.slice(max); }
  }
  if (cur.trim()) out.push(cur);
  return out.length ? out : ["(empty)"];
}

export async function send(chatId: number, text: string) {
  for (const c of chunks(text)) await tg("sendMessage", { chat_id: chatId, text: c, disable_web_page_preview: true });
}
