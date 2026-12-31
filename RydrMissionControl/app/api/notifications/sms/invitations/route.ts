import { randomBytes } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { getMissionControlSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { groupInvites, hash } from "@/lib/smsInvitations";
import { smsInvite } from "@/src/services/notifications/templates/smsInvite";
import { emailService } from "@/src/services/notifications/EmailService";

export const maxDuration = 120;
const reply = (body: object, status = 200) => Response.json(body, { status, headers: {"Cache-Control":"no-store"} });
async function context() {
  const admin = await getMissionControlSession();
  if (!admin || await currentWorkspace() !== "live-beta") return null;
  const db = await getWorkspaceDb();
  const snap = await db.collection("betaWaitlist").where("status","==","approved").get();
  const contacts = groupInvites(snap.docs.map(doc=>({ id: doc.id, data: doc.data() })));
  const sent = db.collection("smsInviteHistory");
  const previous = contacts.length ? await db.getAll(...contacts.map(c=>sent.doc(c.key))) : [];
  const audience = contacts.filter((_,i)=>!previous[i].exists);
  const preview = smsInvite("Alex", "#preview");
  return { db, sent, audience, preview, admin, revision:hash(JSON.stringify([audience,preview.text])) };
}

export async function GET() {
  const ctx = await context();
  if (!ctx) return reply({error:"Live Beta staff access required."},403);
  return reply({ count:ctx.audience.length, revision:ctx.revision, preview:ctx.preview });
}

export async function POST(request: Request) {
  if (request.headers.get("x-rydr-workspace") !== "live-beta" || !request.headers.get("content-type")?.startsWith("application/json"))
    return reply({error:"Invalid request."},403);
  const ctx = await context();
  if (!ctx) return reply({error:"Live Beta staff access required."},403);
  const input = await request.json().catch(()=>null);
  const {db, sent, audience, admin} = ctx;
  if (input?.action !== "sendReviewedInvitations" || input.revision !== ctx.revision || input.count !== audience.length || !audience.length || audience.length > 50)
    return reply({error:"Refresh the preview to verify the audience before sending."},409);
  const campaign = db.collection("audits").doc();
  await campaign.create({ adminUid:admin.uid, action:"Send SMS preference invitations", targetType:"smsInviteHistory",
    targetId:campaign.id, createdAt:FieldValue.serverTimestamp(), count:audience.length });
  let accepted = 0, failed = 0, skipped = 0;
  for (const contact of audience) {
    const token = randomBytes(32).toString("hex");
    const ref = db.collection("smsPreferenceLinks").doc(hash(token));
    const log = sent.doc(contact.key);
    const reserved = await db.runTransaction(async tx=>{
      if ((await tx.get(log)).exists) return false;
      const docs = await tx.getAll(...contact.ids.map(id=>db.collection("betaWaitlist").doc(id)));
      const fresh = groupInvites(docs.map(doc=>({id:doc.id,data:doc.data() ?? {}})));
      if (fresh.length !== 1 || fresh[0].email !== contact.email || fresh[0].phone !== contact.phone ||
          fresh[0].ids.length !== contact.ids.length) return false;
      tx.create(log,{campaign:campaign.id,status:"sending",createdAt:FieldValue.serverTimestamp()});
      tx.create(ref,{ ids:contact.ids, identity:hash(contact.email+"|"+contact.phone),
        expiresAt:Timestamp.fromMillis(Date.now()+14*86400000) });
      return true;
    });
    if (!reserved) { skipped++; continue; }
    const result = await emailService.sendEmail({to:contact.email, replyTo:"support@rydr-go.com",
      ...smsInvite(contact.firstName, "https://rydr-app-missioncontrol.vercel.app/sms-preferences#"+token),
      idempotencyKey:"sms-invite-"+contact.key });
    if (result.ok) accepted++; else failed++;
    await log.update({status:result.ok?"accepted":"check-provider",providerId:result.ok?result.id:null});
    await new Promise(resolve=>setTimeout(resolve,600));
  }
  return reply({accepted,failed,skipped});
}
