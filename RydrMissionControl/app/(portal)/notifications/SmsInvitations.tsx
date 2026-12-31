"use client";
import { useState } from "react";

type Preview = {count:number;revision:string;preview:{html:string;subject:string}};
export default function SmsInvitations(){
  const [data,setData]=useState<Preview>();
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState("");
  async function run(send=false){
    if (send && (!data || !window.confirm(`Send a personal SMS opt-in email to ${data.count} approved contacts now?`))) return;
    setBusy(true); setNote("");
    try{
      const response=await fetch("/api/notifications/sms/invitations",{
        method:send?"POST":"GET",cache:"no-store",
        headers:{"x-rydr-workspace":"live-beta","Content-Type":"application/json"},
        body:send?JSON.stringify({action:"sendReviewedInvitations",count:data?.count,revision:data?.revision}):undefined,
      });
      const result=await response.json();
      if(!response.ok) throw Error(result.error);
      if(send){setData(undefined);setNote(`${result.accepted} accepted by email provider · ${result.failed} need review · ${result.skipped} skipped`);}
      else setData(result);
    }catch(e){setNote(e instanceof Error?e.message:"Check the email provider before retrying.");}
    finally{setBusy(false);}
  }
  return <section className="mc-panel space-y-3">
    <h2 className="font-semibold">Invite approved members to opt in</h2>
    <p className="text-sm text-muted">One personal email per address. Members can choose beta updates, promotions or both without reapplying. Only approved contacts without existing SMS preferences are included.</p>
    {note && <p role="status">{note}</p>}
    {data && <>
      <p className="text-sm font-semibold">{data.count} recipients · {data.preview.subject}</p>
      <iframe title="Example invitation" sandbox="" className="h-[550px] w-full rounded-2xl border" srcDoc={data.preview.html}/>
      <button disabled={busy||!data.count||data.count>50} className="mr-4 rounded-xl bg-ink px-5 py-3 text-sm font-semibold text-white disabled:opacity-50" onClick={()=>run(true)}>Send {data.count} invitations</button>
    </>}
    <button disabled={busy} className="text-sm font-semibold text-fuchsia-800" onClick={()=>data?setData(undefined):run()}>{busy?"Working…":data?"Close preview":"Preview email and recipient count"}</button>
  </section>;
}
