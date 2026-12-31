import { createHash } from "node:crypto";
import { usNumber } from "./sms";

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const emailOf = (row: Record<string, any>) => String(row.email || "").trim().toLowerCase();
export function canInvite(row: Record<string, any>) {
  return row.status === "approved" && ["driver","rider"].includes(row.role) &&
    !!usNumber(row.phoneNumber) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailOf(row)) &&
    !row.smsConsent && !row.promoSmsConsent && !row.smsOptOut && !row.smsOptOutAt && !row.emailOptOut && !row.unsubscribedAt;
}
export function groupInvites(rows: {id:string; data:Record<string,any>}[]) {
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const email = emailOf(row.data);
    groups.set(email, [...(groups.get(email) ?? []), row]);
  }
  return [...groups.entries()].flatMap(([email, members]) => {
    const first = members[0].data;
    const phone = usNumber(first.phoneNumber);
    if (!phone || members.some(m => !canInvite(m.data) || usNumber(m.data.phoneNumber) !== phone)) return [];
    const ids = members.map(m=>m.id).sort();
    return [{ email, phone, ids, firstName: String(first.firstName || "").trim(),
      key: hash("beta-sms-invite-v1/" + email) }];
  }).sort((a,b)=>a.key.localeCompare(b.key));
}
