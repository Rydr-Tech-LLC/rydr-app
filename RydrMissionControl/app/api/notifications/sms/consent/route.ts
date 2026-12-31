import { getAdminSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { emailOf, hash } from "@/lib/smsInvitations";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { consentVersion, usNumber, eligiblePhone, verbalScript, consentRecord } from "@/lib/sms";

export async function GET() {
  if (!await getAdminSession() || await currentWorkspace() !== "live-beta")
    return Response.json({error:"Live Beta admin access required."},{status:403});
  const db = await getWorkspaceDb();
  const [people, history, blocks] = await Promise.all([
    db.collection("betaWaitlist").where("status","==","approved").get(),
    db.collection("smsInviteHistory").select("status","createdAt").get(),
    db.collection("smsSuppression").select("at").get()
  ]);
  const invitations = new Map(history.docs.map(doc=>[doc.id,doc.data()]));
  const suppressed = new Map(blocks.docs.map(doc=>[doc.id,doc.data().at]));
  const rows = people.docs.flatMap(doc=>{
    const member = doc.data();
    if (!["rider","driver"].includes(member.role) || member.deletedAt || member.accountStatus==="removed") return [];
    const invite = invitations.get(hash("beta-sms-invite-v1/"+emailOf(member)));
    const at = suppressed.get(hash(usNumber(member.phoneNumber) ?? ""));
    if (at) member.smsOptOutAt = at;
    return [{id:doc.id,revision:doc.updateTime.toMillis(),...consentRecord(member,invite)}];
  });
  return Response.json(rows.sort((a,b)=>a.name.localeCompare(b.name)),{headers:{"Cache-Control":"private, no-store"}});
}

export async function POST(request: Request) {
  const admin = await getAdminSession();
  if (!admin || await currentWorkspace() !== "live-beta" || request.headers.get("x-rydr-workspace") !== "live-beta" ||
      !request.headers.get("content-type")?.startsWith("application/json"))
    return Response.json({error:"Live Beta admin access required."},{status:403});
  const input = await request.json().catch(()=>null);
  const optIn = input?.action === "verbal";
  if (typeof input?.id !== "string" || !/^[^/]{1,512}$/.test(input.id) || input.confirmed !== true ||
      (!optIn && input.action !== "stop") || !["phone","in person","email","text"].includes(input.channel) ||
      (optIn && !["phone","in person"].includes(input.channel)) ||
      !Number.isSafeInteger(input.at) || input.at <= 0 || input.at > Date.now())
    return Response.json({error:"Confirm the request, method and time."},{status:400});
  const db = await getWorkspaceDb();
  const ref = db.collection("betaWaitlist").doc(input.id);
  const audit = db.collection("audits").doc();
  const ok = await db.runTransaction(async tx=>{
    const doc = await tx.get(ref);
    const member = doc.data();
    const phone = usNumber(member?.phoneNumber);
    if (!member || member.status!=="approved" || member.deletedAt || member.accountStatus==="removed" ||
        !["rider","driver"].includes(member.role) || !phone || phone!==input.phone ||
        doc.updateTime?.toMillis()!==input.revision) return false;
    const block = db.collection("smsSuppression").doc(hash(phone));
    if ((await tx.get(block)).exists) return false;
    const at = Timestamp.fromMillis(input.at);
    const createdAt = FieldValue.serverTimestamp();
    const evidence = {at,channel:input.channel,adminUid:admin.uid,auditId:audit.id};
    if (optIn) {
      if (member.smsOptOut || member.smsOptOutAt || eligiblePhone(member)) return false;
      tx.update(ref,{smsConsent:{...evidence,phone,source:"Verbal · "+input.channel,version:consentVersion}});
    } else {
      tx.create(block,{...evidence,createdAt});
      tx.update(ref,{smsOptOut:true,smsOptOutAt:at});
    }
    tx.create(audit,{...evidence,createdAt,action:optIn?"Record verbal beta SMS consent":"Stop all SMS",
      targetType:"betaWaitlist",targetId:doc.id,phone, ...(optIn?{script:verbalScript,version:consentVersion}:{})});
    return true;
  });
  return ok ? Response.json({saved:true}) : Response.json({error:"Preferences changed or blocked. Refresh before continuing."},{status:409});
}
