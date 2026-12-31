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
  return name.trim().toLowerCase().replace(/\s+/g, " ").split(" ").some((_, i, parts) =>
    parts.slice(i).join(" ").startsWith(term));
}

export function directoryPerson(source: string, data: Record<string, any>) {
  if (source === "betaWaitlist") return data;
  const driver = source === "drivers";
  const active = (data.accountStatus ?? "active") === "active" && !data.disabled && !data.deletedAt;
  return {
    ...data, role:driver ? "driver" : "rider",
    phoneNumber:data.phoneE164 || data.phoneNumber,
    status:active ? (driver ? data.driverApprovalStatus ?? "pending" : "approved") : "inactive",
  };
}

export function directoryName(data: Record<string, any>) {
  const pair = [data.firstName || data.legalFirstName, data.lastName || data.legalLastName]
    .filter(Boolean).join(" ").trim();
  return String(pair || data.legalName || data.displayName || "Name unavailable").trim().replace(/\s+/g," ");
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

export function consentRecord(member: Record<string,any>, invite?: Record<string,any>) {
  const stopped = !!(member.smsOptOut || member.smsOptOutAt);
  const choices = [false,true].flatMap(promo=>{
    if (!eligiblePhone(member,promo)) return [];
    const consent = promo ? member.promoSmsConsent : member.smsConsent;
    return [{label:promo ? "Promotions" : "Beta updates", source:String(consent.source || "Unknown source"),
      at:consent.at?.toMillis?.() ?? null}];
  });
  return {
    name:directoryName(member), phone:usNumber(member.phoneNumber) ?? "", role:String(member.role),
    status:stopped ? "Opted out" : choices.length ? "Opted in" : "Awaiting consent",
    choices, stoppedAt:member.smsOptOutAt?.toMillis?.() ?? null,
    invitation:invite?.status==="accepted" ? "Sent" : invite?.status==="sending" ? "Sending" : invite ? "Check provider" : "No record",
    invitedAt:invite?.createdAt?.toMillis?.() ?? null
  };
}

export const verbalScript = "May Rydr send automated Live Beta approval updates, launch announcements and reminders to this number for your approved rider or driver roles, including both if you have both? Consent is optional and isn’t required to join or buy anything. Frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. Terms and privacy information are at rydr-go.com. Do you agree?";

// The waitlist can contain a separate application for each role.
export function consentGroups<T extends {id:string; data():Record<string,any>; updateTime:{toMillis():number}}>(docs:T[]) {
  const groups = new Map<string,T[]>();
  for (const doc of docs) {
    const m = doc.data();
    if (m.status!=="approved" || !["rider","driver"].includes(m.role) || m.deletedAt || m.accountStatus==="removed") continue;
    const phone = usNumber(m.phoneNumber);
    const email = String(m.email || "").trim().toLowerCase();
    const key = phone && email ? JSON.stringify([phone,email]) : doc.id;
    const group = groups.get(key) ?? [];
    group.push(doc);
    groups.set(key,group);
  }
  return [...groups.values()].map(group=>{
    group.sort((a,b)=>a.id.localeCompare(b.id));
    const revision = JSON.stringify(group.map(d=>[d.id,d.updateTime.toMillis()]));
    const role = [...new Set(group.map(d=>String(d.data().role)))].sort().reverse().join(" & ");
    return {group,role,revision};
  });
}

export function groupedConsent(members:Record<string,any>[], invite?:Record<string,any>, blockedAt?:unknown) {
  const records = members.map(m=>consentRecord(m,invite));
  const stop = records.find(r=>r.status==="Opted out");
  const first = records[0];
  const stopped = !!blockedAt || !!stop;
  const choices = stopped ? [] : records.flatMap(r=>r.choices.map(c=>({...c,role:r.role})));
  const common = choices.filter((c,i)=>choices.findIndex(other=>other.label===c.label && other.source===c.source && other.at===c.at)===i);
  return {...first,
    status:stopped ? "Opted out" : choices.length ? "Opted in" : "Awaiting consent",
    stoppedAt:blockedAt ? consentRecord({...members[0],smsOptOutAt:blockedAt}).stoppedAt : stop?.stoppedAt ?? null,
    betaComplete:members.every(m=>!!eligiblePhone(m)),
    choices:common.map(c=>{
      const shared = choices.filter(other=>other.label===c.label && other.source===c.source && other.at===c.at).length===members.length;
      return {...c,label:shared ? c.label : c.label+" · "+c.role};
    })
  };
}

// Restore the editable portion only. Rebuilding must reproduce the exact sent body.
export function smsDraftText(body:string, promotion?:{copy:string}) {
  const prefix="Rydr: ";
  const suffix=" Reply STOP to opt out.";
  const inner=body.slice(prefix.length,-suffix.length);
  const text=promotion ? inner.slice(promotion.copy.length).trim() : inner;
  if (text.length>500 || smsBody([promotion?.copy,text.trim()].filter(Boolean).join(" "))!==body) return null;
  return text;
}

export function resendSelection(
  contacts: {id:string;phone:string;role:string;status:string;beta:boolean;promo:boolean}[],
  results: Map<string,string>, failedOnly:boolean, promotion?:{role:string;approvedOnly:boolean}
) {
  const selected=new Map<string,string>();
  for(const person of contacts){
    const result=results.get(person.phone);
    if(result!=="failed" && (failedOnly || result!=="accepted")) continue;
    if(promotion ? !person.promo || person.role!==promotion.role || (promotion.approvedOnly && person.status!=="approved") : !person.beta) continue;
    selected.set(person.phone,person.id);
  }
  return [...selected.values()];
}
