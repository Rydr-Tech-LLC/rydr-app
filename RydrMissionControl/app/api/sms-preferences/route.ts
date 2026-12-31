import { FieldValue } from "firebase-admin/firestore";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { currentWorkspace } from "@/lib/workspace";
import { consentVersion, promoConsentVersion } from "@/lib/sms";
import { groupInvites, hash } from "@/lib/smsInvitations";

export async function POST(request: Request) {
  const invalid = () => Response.json({ error:"This link is invalid, expired or already used. Contact support@rydr-go.com for help." },{status:400});
  if (await currentWorkspace() !== "live-beta" || !request.headers.get("content-type")?.startsWith("application/json")) return invalid();
  const input = await request.json().catch(()=>null);
  if (typeof input?.token !== "string" || !/^[a-f0-9]{64}$/.test(input.token)) return invalid();
  const save = input.action === "save";
  if (save && (typeof input.beta !== "boolean" || typeof input.promo !== "boolean" || !(input.beta || input.promo))) return invalid();
  if (!save && input.action !== "check") return invalid();
  const db = await getWorkspaceDb();
  const link = db.collection("smsPreferenceLinks").doc(hash(input.token));
  const result = await db.runTransaction(async tx=>{
    const data = (await tx.get(link)).data();
    if (!data || data.usedAt || !(data.expiresAt?.toMillis() > Date.now()) || !data.ids?.length) return null;
    const refs = (data.ids as string[]).map(id=>db.collection("betaWaitlist").doc(id));
    const rows = await tx.getAll(...refs);
    const groups = groupInvites(rows.map(doc=>({id:doc.id,data:doc.data() ?? {}})));
    const person = groups[0];
    if (groups.length !== 1 || person.ids.length !== refs.length || hash(person.email+"|"+person.phone) !== data.identity) return null;
    if ((await tx.get(db.collection("smsSuppression").doc(hash(person.phone)))).exists) return null;
    if (!save) return {ending:person.phone.slice(-4),bothRoles:person.ids.length>1};
    const at = FieldValue.serverTimestamp();
    const consent = { at, phone:person.phone, source:"live-beta-email-preferences", linkId:link.id };
    for (const ref of refs) tx.update(ref,{
      ...(input.beta ? { smsConsent:{...consent,version:consentVersion} } : {}),
      ...(input.promo ? { promoSmsConsent:{...consent,version:promoConsentVersion} } : {}),
    });
    tx.update(link,{usedAt:at,beta:input.beta,promo:input.promo});
    return {saved:true};
  });
  return result ? Response.json(result,{headers:{"Cache-Control":"no-store"}}) : invalid();
}
