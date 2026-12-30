import "server-only";
import { usNumber } from "./sms";

export function smsConfig() {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_MESSAGING_SERVICE_SID: service, TWILIO_PHONE_NUMBER: from } = process.env;
  if (!sid || !/^AC[a-z0-9]{32}$/i.test(sid) || !token) return null;
  const sender = service ? (/^MG[a-z0-9]{32}$/i.test(service) ? { MessagingServiceSid: service } : null)
    : usNumber(from) ? { From: usNumber(from)! } : null;
  return sender ? { sid, token, sender } : null;
}
export async function sendText(config: NonNullable<ReturnType<typeof smsConfig>>, to: string, body: string) {
  const form = new URLSearchParams({ To: to, Body: body });
  for (const [key, value] of Object.entries(config.sender)) form.set(key, value);
  try {
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.sid}/Messages.json`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(7000),
      headers: { Authorization: "Basic " + Buffer.from(config.sid + ":" + config.token).toString("base64") },
      body: form,
    });
    const result = await response.json();
    if (response.ok && result.sid && !["failed", "undelivered"].includes(result.status))
      return { status: "accepted", sid: result.sid };
    const code = result.error_code ?? result.code;
    return { status: code === 21610 ? "blocked" : response.status >= 500 ? "unknown" : "failed", code: Number(code) || null };
  } catch {
    return { status: "unknown" };
  }
}
