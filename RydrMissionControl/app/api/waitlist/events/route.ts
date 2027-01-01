import {recordVisit} from "@/lib/recordVisit";
import { FieldValue } from "firebase-admin/firestore";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { currentWorkspace } from "@/lib/workspace";
import { visitKey } from "@/lib/conversions";

async function allowed(request:Request){
  const origin=request.headers.get("origin");
  if(!origin || !["https://www.rydr-go.com","https://rydr-go.com"].includes(origin) ||
     await currentWorkspace()!=="live-beta")return null;
  return {"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Headers":"Content-Type",
    "Access-Control-Allow-Methods":"POST, OPTIONS","Vary":"Origin","Cache-Control":"no-store"};
}
export async function OPTIONS(request:Request){
  const headers=await allowed(request);
  return new Response(null,headers?{status:204,headers}:{status:403});
}
export async function POST(request:Request){
  const headers=await allowed(request);
  if(!headers)return new Response(null,{status:403});
  const body=await request.json().catch(()=>null);
  const visit=visitKey(body?.visitId,body?.channel);
  if(!visit || !["view","rider","driver","join","start"].includes(body.event))
    return new Response(null,{status:400,headers});
  await recordVisit(await getWorkspaceDb(),visit,body.event==="view"
    ? {pageViews:FieldValue.increment(1)}
    : {[body.event]:FieldValue.serverTimestamp()});
  return new Response(null,{status:204,headers});
}
