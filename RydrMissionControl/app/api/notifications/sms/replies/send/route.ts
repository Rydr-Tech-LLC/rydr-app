import { createHash } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { getMissionControlSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { smsConfig, senderReadiness, sendText } from "@/lib/twilioSms";
import { verifyReplyTarget } from "@/lib/smsReplies";
import { smsBody, usNumber } from "@/lib/sms";

const error=(error:string,status=400)=>Response.json({error},{status});

export async function POST(request:Request) {
  const staff=await getMissionControlSession();
  if(!staff || await currentWorkspace()!=="live-beta" || request.headers.get("x-rydr-workspace")!=="live-beta")
    return error("Live Beta staff access required.",403);
  if(!request.headers.get("content-type")?.startsWith("application/json"))return error("Invalid request.");
  const input=await request.json().catch(()=>null);
  const phone=usNumber(input?.phone);
  if(!phone || typeof input.id!=="string" || !/^(SM|MM)[a-fA-F0-9]{32}$/.test(input.id) ||
    typeof input.text!=="string" || !input.text.trim() || input.text.length>500 ||
    typeof input.requestId!=="string" || !/^[0-9a-f-]{36}$/.test(input.requestId))return error("Check the message and recipient.");
  const config=smsConfig();
  if(!config?.sender.From || phone===config.sender.From)return error("Check the Twilio sender.",409);
  const sender=await senderReadiness(config);
  if(!sender.ready)return error(sender.message,409);
  try {
    if(!await verifyReplyTarget(config,phone,input.id))
      return error("Could not verify this incoming text or the sender requested an opt-out.",409);
  } catch {return error("Twilio could not verify this conversation. Try again.",502);}
  const db=await getWorkspaceDb();
  const state=db.collection("smsInboxState").doc(input.id);
  const block=db.collection("smsSuppression").doc(createHash("sha256").update(phone).digest("hex"));
  const audit=db.collection("audits").doc("sms-reply-"+input.requestId);
  const at=FieldValue.serverTimestamp();
  const reserved=await db.runTransaction(async tx=>{
    const [message,suppressed,prior]=await tx.getAll(state,block,audit);
    const data=message.data();
    if(suppressed.exists || prior.exists || data?.deleted || data?.replyStatus==="sending" ||
       data?.replyStatus==="unknown" || data?.replyStatus==="blocked" ||
       (data?.replyId??null)!==(input.previousId??null))return false;
    tx.create(audit,{adminUid:staff.uid,action:"Reply to incoming SMS",targetType:"smsInboxState",
      targetId:input.id,createdAt:at,status:"sending"});
    tx.set(state,{replyStatus:"sending"},{merge:true});
    return true;
  });
  if(!reserved)return error("This message changed, was already submitted or is blocked. Refresh the inbox before retrying.",409);
  const result=await sendText(config,phone,smsBody(input.text));
  const batch=db.batch();
  batch.update(audit,{...result,updatedAt:FieldValue.serverTimestamp()});
  batch.set(state,{replyStatus:result.status,...(result.status==="accepted"?
    {replyId:result.sid,read:true,updatedAt:FieldValue.serverTimestamp(),updatedBy:staff.uid}:{})},{merge:true});
  await batch.commit();
  return Response.json({status:result.status,replyId:result.sid});
}
