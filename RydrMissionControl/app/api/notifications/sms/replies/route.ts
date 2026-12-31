import { getMissionControlSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { smsConfig } from "@/lib/twilioSms";
import { readMessages } from "@/lib/smsReplies";

const json=(body:object,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}});
export async function POST(request:Request) {
  if (!await getMissionControlSession() || await currentWorkspace()!=="live-beta" ||
      request.headers.get("x-rydr-workspace")!=="live-beta") return json({error:"Live Beta staff access required."},403);
  const config=smsConfig();
  if (!config?.sender.From) return json({error:"Set the Twilio number to load replies."},503);
  const input=await request.json().catch(()=>null);
  if (!input || (input.peer!=null && (typeof input.peer!=="string" || !/^\+[1-9]\d{6,14}$/.test(input.peer))) ||
    (input.page!=null && (typeof input.page!=="string" || input.page.length>1024))) return json({error:"Invalid message query."},400);
  try { return json(await readMessages(config,input.peer,input.page)); }
  catch { return json({error:"Could not retrieve messages from Twilio. Refresh to try again."},502); }
}
