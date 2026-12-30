export const consentVersion = "beta-sms-v1";
export const smsLimit = 50;
export function smsBody(text: string) {
  return `Rydr: ${text.trim()} Reply STOP to opt out.`;
}
export function usNumber(value: unknown) {
  if (typeof value !== "string" || !/^\+?[\d ().-]+$/.test(value)) return null;
  const digits = value.replace(/\D/g, "").replace(/^1/, "");
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? "+1" + digits : null;
}
export function eligiblePhone(data: Record<string, any>) {
  const consent = data.smsConsent;
  const phone = usNumber(data.phoneNumber);
  if (!phone || consent?.version !== consentVersion || !consent.at || consent.phone !== phone ||
      data.smsOptOut || data.smsOptOutAt || !["approved", "pending"].includes(data.status) ||
      !["rider", "driver"].includes(data.role)) return null;
  return phone;
}
