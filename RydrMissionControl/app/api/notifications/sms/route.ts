import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { getAdminSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { consentVersion, eligiblePhone, smsBody, smsLimit } from "@/lib/sms";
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
  const [sender, people, recent] = await Promise.all([
    senderReadiness(),
    db.collection("betaWaitlist").where("smsConsent.version", "==", consentVersion).get(),
    db.collection(history).orderBy("createdAt", "desc").limit(10).get(),
  ]);
  const recipients = people.docs.flatMap(doc => {
    const data = doc.data();
    const phone = eligiblePhone(data);
    if (!phone) return [];
    return [{ id: doc.id, name: [data.firstName, data.lastName].join(" ").trim(),
      role: data.role, status: data.status, ending: phone.slice(-4),
      revision: digest(doc.id + doc.updateTime.toMillis()) }];
  });
  return NextResponse.json({ sender, recipients, recent: recent.docs.map(doc => {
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
  if (typeof input?.text !== "string" || !input.text.trim() || input.text.length > 500 ||
      typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id) ||
      !Array.isArray(input.people) || !input.people.length || input.people.length > smsLimit ||
      input.people.some((item: any) => typeof item?.id !== "string" || !/^[\w-]{1,128}$/.test(item.id)))
    return error("Choose eligible recipients and enter a message.");
  const sender = await senderReadiness(config);
  if (!sender.ready) return error(sender.message, 409);
  const { uid, db } = context;
  const body = smsBody(input.text);
  const record = db.collection(history).doc(input.id);
  const audit = db.collection("audits").doc();
  const refs = input.people.map((item: { id: string }) => db.collection("betaWaitlist").doc(item.id));
  const plan = await db.runTransaction(async tx => {
    if ((await tx.get(record)).exists) return null;
    const docs = await tx.getAll(...refs);
    const phones = new Set<string>();
    for (const doc of docs) {
      const phone = eligiblePhone(doc.data() ?? {});
      if (!phone || !doc.updateTime || !input.people.some((item: any) =>
        item.id === doc.id && item.revision === digest(doc.id + doc.updateTime!.toMillis()))) return null;
      phones.add(phone);
    }
    const createdAt = FieldValue.serverTimestamp();
    tx.create(record, { body, createdBy: uid, createdAt, status: "sending", size: phones.size, counts: {} });
    tx.create(audit, { adminUid: uid, action: "Send beta SMS", targetType: history, targetId: record.id, createdAt });
    return [...phones];
  });
  if (!plan) return error("Already submitted or recipient details changed. Refresh and check history before sending again.", 409);
  const counts: Record<string, number> = {};
  for (let start = 0; start < plan.length; start += 5) {
    await Promise.all(plan.slice(start, start + 5).map(async phone => {
      const result = await sendText(config, phone, body);
      counts[result.status] = (counts[result.status] ?? 0) + 1;
      await record.collection("results").doc(digest(phone)).create({ ...result, ending: phone.slice(-4) });
    }));
    await record.update({ counts });
  }
  await record.update({ status: "completed" });
  return NextResponse.json({ counts });
}
