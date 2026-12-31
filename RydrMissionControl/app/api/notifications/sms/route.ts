import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { FieldValue, type DocumentReference } from "firebase-admin/firestore";
import { getAdminSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { directoryPerson, directoryName, usNumber, smsPromotion, eligiblePhone, smsBody, smsLimit } from "@/lib/sms";
import { sendText, smsConfig, senderReadiness } from "@/lib/twilioSms";

export const maxDuration = 120;
const error = (message: string, status = 400) => NextResponse.json({ error: message }, { status });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const history = "smsAnnouncements";

async function access() {
  const session = await getAdminSession();
  if (!session || await currentWorkspace() !== "live-beta") return null;
  return { uid: session.uid, db: await getWorkspaceDb() };
}

export async function GET() {
  const context = await access();
  if (!context) return error("Live Beta admin access required.", 403);
  const { db } = context;
  const fields = ["firstName","lastName","legalFirstName","legalLastName","legalName","displayName","phoneNumber","phoneE164",
    "accountStatus","driverApprovalStatus","deletedAt","disabled","smsConsent","promoSmsConsent","smsOptOut","smsOptOutAt"];
  const [sender, people, recent, riders, drivers, offers, blocks] = await Promise.all([
    senderReadiness(),
    db.collection("betaWaitlist").get(),
    db.collection(history).orderBy("createdAt", "desc").limit(10).get(),
    db.collection("riders").select(...fields).get(),
    db.collection("drivers").select(...fields).get(),
    db.collection("promotions").where("status", "==", "active").get(),
    db.collection("smsSuppression").select("at").get(),
  ]);
  const promotions = offers.docs.flatMap(doc => {
    const offer = smsPromotion(doc.data());
    return offer ? [{ ...offer, id: doc.id, revision: doc.updateTime.toMillis() }] : [];
  });
  const suppressed = new Set(blocks.docs.map(doc=>doc.id));
  const recipients = [...people.docs,...riders.docs,...drivers.docs].flatMap(doc => {
    const source = doc.ref.parent.id;
    const data = directoryPerson(source,doc.data());
    if (!["rider","driver"].includes(data.role) || data.deletedAt || data.accountStatus === "removed") return [];
    const phone = usNumber(data.phoneNumber) ?? "";
    if (phone && suppressed.has(digest(phone))) data.smsOptOut = true;
    return [{ id:source + ":" + doc.id, source, name:directoryName(data), phone, ending:phone.slice(-4),
      beta:!!eligiblePhone(data), promo:!!eligiblePhone(data,true), role:data.role, status:data.status ?? "pending",
      revision:digest(doc.id + doc.updateTime.toMillis()) }];
  });
  return NextResponse.json({ sender, recipients, promotions, recent: recent.docs.map(doc => {
    const { createdAt, body, counts, size, status } = doc.data();
    return { id: doc.id, at: createdAt.toDate().toISOString(), body, counts, size, status };
  }) }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: NextRequest) {
  const context = await access();
  if (!context) return error("Live Beta admin access required.", 403);
  if (!request.headers.get("content-type")?.startsWith("application/json") ||
      request.headers.get("x-rydr-workspace") !== "live-beta") return error("Invalid request.", 403);
  const config = smsConfig();
  if (!config) return error("Twilio is not configured.", 503);
  const input = await request.json().catch(() => null);
  const isPromo = input?.promotionId != null;
  if (isPromo && (typeof input.promotionId !== "string" || !/^[\w-]{1,128}$/.test(input.promotionId)))
    return error("Choose an active promotion.");
  if (typeof input?.text !== "string" || (!isPromo && !input.text.trim()) || input.text.length > 500 ||
      typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id) ||
      !Array.isArray(input.people) || !input.people.length || input.people.length > smsLimit ||
      input.people.some((item: any) => typeof item?.id !== "string" || !/^(?:(?:betaWaitlist|riders|drivers):)?[\w-]{1,128}$/.test(item.id)))
    return error("Choose eligible recipients and enter a message.");
  const sender = await senderReadiness(config);
  if (!sender.ready) return error(sender.message, 409);
  if (isPromo && !("marketing" in sender && sender.marketing)) return error("Twilio marketing approval is required.", 409);
  const { uid, db } = context;
  const record = db.collection(history).doc(input.id);
  const audit = db.collection("audits").doc();
  const refs: DocumentReference[] = input.people.map((item: { id: string }) => {
    const [source,id] = item.id.includes(":") ? item.id.split(":") : ["betaWaitlist",item.id];
    return db.collection(source).doc(id);
  });
  const plan = await db.runTransaction(async tx => {
    if ((await tx.get(record)).exists) return null;
    const promotion = isPromo ? await tx.get(db.collection("promotions").doc(input.promotionId)) : null;
    const offer = promotion && smsPromotion(promotion.data() ?? {});
    if (isPromo && (!offer || promotion?.updateTime?.toMillis() !== input.promotionRevision)) return null;
    const body = smsBody([offer?.copy, input.text.trim()].filter(Boolean).join(" "));
    if (body.length > 600) return null;
    const docs = await tx.getAll(...refs);
    const phones = new Set<string>();
    for (const doc of docs) {
      const source = doc.ref?.parent.id ?? "betaWaitlist";
      const person = directoryPerson(source,doc.data() ?? {});
      if (offer && (person.role !== offer.role || (offer.approvedOnly && person.status !== "approved"))) return null;
      const phone = eligiblePhone(person, isPromo);
      if (!phone || !doc.updateTime || !input.people.some((item: any) =>
        (item.id === source + ":" + doc.id || (source === "betaWaitlist" && item.id === doc.id)) && item.revision === digest(doc.id + doc.updateTime!.toMillis()))) return null;
      phones.add(phone);
    }
    const blocks = await tx.getAll(...[...phones].map(phone=>db.collection("smsSuppression").doc(digest(phone))));
    if (blocks.some(doc=>doc.exists)) return null;
    const createdAt = FieldValue.serverTimestamp();
    tx.create(record, { body, promotionId: input.promotionId ?? null, createdBy: uid, createdAt, status: "sending", size: phones.size, counts: {} });
    tx.create(audit, { adminUid: uid, action: isPromo ? "Send promotion SMS" : "Send beta SMS", targetType: history, targetId: record.id, createdAt });
    return { phones: [...phones], body };
  });
  if (!plan) return error("Already submitted or recipient or promotion details changed. Refresh and check history before sending again.", 409);
  const counts: Record<string, number> = {};
  for (let start = 0; start < plan.phones.length; start += 5) {
    await Promise.all(plan.phones.slice(start, start + 5).map(async phone => {
      const result = await sendText(config, phone, plan.body);
      counts[result.status] = (counts[result.status] ?? 0) + 1;
      await record.collection("results").doc(digest(phone)).create({ ...result, ending: phone.slice(-4) });
    }));
    await record.update({ counts });
  }
  await record.update({ status: "completed" });
  return NextResponse.json({ counts });
}
