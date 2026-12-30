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
export function eligiblePhone(data: Record<string, any>, promo = false) {
  const consent = promo ? data.promoSmsConsent : data.smsConsent;
  const phone = usNumber(data.phoneNumber);
  if (!phone || consent?.version !== (promo ? promoConsentVersion : consentVersion) || !consent.at || consent.phone !== phone ||
      data.smsOptOut || data.smsOptOutAt || !["approved", "pending"].includes(data.status) ||
      !["rider", "driver"].includes(data.role)) return null;
  return phone;
}

export const promoConsentVersion = "promo-sms-v1";

export function matchesContact(name: string, phone: string, query: string) {
  const term = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!term) return true;
  if (/^[+\d ().-]+$/.test(term)) {
    const digits = term.replace(/\D/g, "");
    return !!digits && phone.replace(/\D/g, "").includes(digits);
  }
  return name.toLowerCase().replace(/\s+/g, " ").includes(term);
}

export function smsPromotion(data: Record<string, any>, now = Date.now()) {
  if (data.status !== "active" || data.archivedAt || !data.title?.trim() ||
      !(data.startsAt?.toMillis() <= now && now < data.endsAt?.toMillis()) ||
      !["riders","drivers"].includes(data.audience) ||
      !["all","beta"].includes(data.audienceRule ?? "all")) return null;
  const code = data.applicationMode === "code" ? data.promoCode?.trim() : "";
  if (data.applicationMode === "code" && !code) return null;
  const expires = new Date(data.endsAt.toMillis()).toLocaleString("en-US", {
    timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
  const copy = [data.title.trim(), code && "Use code " + code + ".", "Ends " + expires + " ET. Terms apply."].filter(Boolean).join(" ");
  return { title: String(data.title), role: data.audience === "riders" ? "rider" : "driver", copy, approvedOnly: !!data.betaOnly || data.audienceRule === "beta" };
}
