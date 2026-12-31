import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { FieldValue } from "firebase-admin/firestore";
import { getMissionControlSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { smsConfig } from "@/lib/twilioSms";
import { readMessages } from "@/lib/smsReplies";

const json=(body:object,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}});
export async function POST(request:Request) {
  const session=await getMissionControlSession();
  if (!session || await currentWorkspace()!=="live-beta" ||
      request.headers.get("x-rydr-workspace")!=="live-beta") return json({error:"Live Beta staff access required."},403);
  const config=smsConfig();
  if (!config?.sender.From) return json({error:"Set the Twilio number to load replies."},503);
  const input=await request.json().catch(()=>null);
  if (!input || (input.peer!=null && (typeof input.peer!=="string" || !/^\+[1-9]\d{6,14}$/.test(input.peer))) ||
    (input.page!=null && (typeof input.page!=="string" || input.page.length>1024))) return json({error:"Invalid message query."},400);
  const states=(await getWorkspaceDb()).collection("smsInboxState");
  if (input.action!==undefined) {
    if (!request.headers.get("content-type")?.startsWith("application/json") ||
        !["read","unread","delete"].includes(input.action) || typeof input.id!=="string" ||
        !/^(SM|MM)[a-fA-F0-9]{32}$/.test(input.id) || input.peer!=null || input.page!=null)
      return json({error:"Invalid inbox action."},400);
    try {
      // Separate fields ensure a stale read/unread update can never undo a deletion.
      const at=FieldValue.serverTimestamp();
      await states.doc(input.id).set(input.action==="delete"
        ? {deleted:true,deletedBy:session.uid,deletedAt:at}
        : {read:input.action==="read",updatedBy:session.uid,updatedAt:at},{merge:true});
      return json({saved:true});
    } catch { return json({error:"Could not save this inbox change. Try again."},503); }
  }
  try {
    const result=await readMessages(config,input.peer,input.page);
    if(input.peer) return json(result);
    const changes=await states.select("read","deleted","replyStatus","replyId").get();
    const removed:string[]=[], seen:string[]=[];
    const replies:Record<string,{status:string;id?:string}>={};
    for(const doc of changes.docs){
      const data=doc.data();
      if(data.replyStatus && !data.deleted) replies[doc.id]={status:data.replyStatus,id:data.replyId};
      if(doc.data().deleted) removed.push(doc.id);
      else if(doc.data().read) seen.push(doc.id);
    }
    const deleted=new Set(removed);
    return json({...result,messages:result.messages.filter(m=>!deleted.has(m.id)),removed,seen,replies});
  } catch { return json({error:"Could not retrieve the inbox. Refresh to try again."},502); }
}
