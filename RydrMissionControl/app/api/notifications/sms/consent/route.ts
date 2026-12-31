import { getMissionControlSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { emailOf, hash } from "@/lib/smsInvitations";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { consentVersion, usNumber, eligiblePhone, verbalScript, consentGroups, groupedConsent } from "@/lib/sms";

export async function GET() {
  if (!await getMissionControlSession() || await currentWorkspace() !== "live-beta")
    return Response.json({error:"Live Beta staff access required."},{status:403});
  const db = await getWorkspaceDb();
  const [people, history, blocks] = await Promise.all([
    db.collection("betaWaitlist").where("status","==","approved").get(),
    db.collection("smsInviteHistory").select("status","createdAt").get(),
    db.collection("smsSuppression").select("at").get()
  ]);
  const invitations = new Map(history.docs.map(doc=>[doc.id,doc.data()]));
  const suppressed = new Map(blocks.docs.map(doc=>[doc.id,doc.data().at]));
  const rows = consentGroups(people.docs).map(({group,role,revision})=>{
    const member = group[0].data();
    const invite = invitations.get(hash("beta-sms-invite-v1/"+emailOf(member)));
    const at = suppressed.get(hash(usNumber(member.phoneNumber) ?? ""));
    return {id:group[0].id,revision:hash(revision),...groupedConsent(group.map(d=>d.data()),invite,at),role};
  });
  return Response.json(rows.sort((a,b)=>a.name.localeCompare(b.name)),{headers:{"Cache-Control":"private, no-store"}});
}

export async function POST(request: Request) {
  const admin = await getMissionControlSession();
  if (!admin || await currentWorkspace() !== "live-beta" || request.headers.get("x-rydr-workspace") !== "live-beta" ||
      !request.headers.get("content-type")?.startsWith("application/json"))
    return Response.json({error:"Live Beta staff access required."},{status:403});
  const input = await request.json().catch(()=>null);
  const optIn = input?.action === "verbal";
  if (typeof input?.id !== "string" || !/^[^/]{1,512}$/.test(input.id) || input.confirmed !== true ||
      (!optIn && input.action !== "stop") || !["phone","in person","email","text"].includes(input.channel) ||
      (optIn && !["phone","in person"].includes(input.channel)) ||
      !Number.isSafeInteger(input.at) || input.at <= 0 || input.at > Date.now())
    return Response.json({error:"Confirm the request, method and time."},{status:400});
  const db = await getWorkspaceDb();
  const approved = db.collection("betaWaitlist").where("status","==","approved");
  const audit = db.collection("audits").doc();
  const ok = await db.runTransaction(async tx=>{
    const match = consentGroups((await tx.get(approved)).docs).find(({group})=>group[0].id===input.id);
    if (!match || hash(match.revision)!==input.revision) return false;
    const docs = match.group;
    const phone = usNumber(docs[0].data().phoneNumber);
    if (!phone || phone!==input.phone) return false;
    const block = db.collection("smsSuppression").doc(hash(phone));
    if ((await tx.get(block)).exists) return false;
    const at = Timestamp.fromMillis(input.at);
    const createdAt = FieldValue.serverTimestamp();
    const evidence = {at,channel:input.channel,adminUid:admin.uid,auditId:audit.id};
    if (optIn) {
      if (docs.some(d=>d.data().smsOptOut || d.data().smsOptOutAt) || docs.every(d=>eligiblePhone(d.data()))) return false;
      for (const doc of docs) tx.update(doc.ref,{smsConsent:{...evidence,phone,source:"Verbal · "+input.channel,version:consentVersion}});
    } else {
      tx.create(block,{...evidence,createdAt});
      for (const doc of docs) tx.update(doc.ref,{smsOptOut:true,smsOptOutAt:at});
    }
    tx.create(audit,{...evidence,createdAt,action:optIn?"Record verbal beta SMS consent":"Stop all SMS",
      targetType:"betaWaitlist",targetId:input.id,targetIds:docs.map(d=>d.id),phone, ...(optIn?{script:verbalScript,version:consentVersion}:{})});
    return true;
  });
  return ok ? Response.json({saved:true}) : Response.json({error:"Preferences changed or blocked. Refresh before continuing."},{status:409});
}
