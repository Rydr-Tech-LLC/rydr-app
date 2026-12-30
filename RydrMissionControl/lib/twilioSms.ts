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

// Check the exact sending number. Registration belongs to a number, not an account.
export async function senderReadiness(config = smsConfig()) {
  const blocked = (message: string) => ({ ready: false, message });
  if (!config) return blocked("Set the Twilio credentials and sending number.");
  const phone = config.sender.From;
  if (!phone) return blocked("Specify the registered toll-free number to verify this sender.");
  const headers = { Authorization: "Basic " + Buffer.from(config.sid + ":" + config.token).toString("base64") };
  const read = (url: string) => fetch(url, { headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000) });
  const unavailable = blocked("Could not confirm Twilio registration. Check the connection and try again.");
  try {
    const numbers = await read(`https://api.twilio.com/2010-04-01/Accounts/${config.sid}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(phone)}`);
    if (numbers.status === 401 || numbers.status === 403) return blocked("Twilio denied access. Check the account credentials.");
    if (!numbers.ok) return unavailable;
    const sender = (await numbers.json()).incoming_phone_numbers.find((item: any) => item.phone_number === phone);
    if (!sender?.sid || !(sender.capabilities?.sms || sender.capabilities?.SMS)) return blocked("No matching SMS number found in this Twilio account.");
    const response = await read(`https://messaging.twilio.com/v1/Tollfree/Verifications?TollfreePhoneNumberSid=${encodeURIComponent(sender.sid)}`);
    if (!response.ok) return unavailable;
    const data = await response.json();
    const rows = data[data.meta?.key] ?? data.verifications ?? data.tollfree_verifications;
    if (!Array.isArray(rows)) return unavailable;
    const latest = rows.filter(item => item.tollfree_phone_number_sid === sender.sid && item.account_sid === config.sid)
      .sort((a,b) => Date.parse(b.date_created) - Date.parse(a.date_created))[0];
    const label = "Twilio •••• " + phone.slice(-4);
    switch (latest?.status) {
      case "TWILIO_APPROVED": return { ready: true, marketing: Array.isArray(latest.use_case_categories) && latest.use_case_categories.includes("MARKETING"), message: label + " · Toll-free registration approved" };
      case "PENDING_REVIEW":
      case "IN_REVIEW": return blocked(label + " · Registration under review. You can draft a text while you wait.");
      case "TWILIO_REJECTED": return blocked(label + " · Registration rejected. Review the submission in Twilio.");
      default: return blocked(label + " · No confirmed registration. Check the number in Twilio.");
    }
  } catch { return unavailable; }
}
