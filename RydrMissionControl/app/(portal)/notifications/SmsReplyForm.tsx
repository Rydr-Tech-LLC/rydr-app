"use client";

import {useState} from "react";
import {Reply, Send} from "lucide-react";
import type {SmsReply} from "@/lib/smsReplies";
import {smsBody} from "@/lib/sms";

export type ReplyState={status:string;id?:string};
const notices:Record<string,string>={
  sending:"Submitting reply… Check Twilio before retrying if this persists.",
  unknown:"Reply status uncertain. Check Twilio before retrying.",
  failed:"Twilio rejected the reply. Check the number and try again.",
  blocked:"Twilio blocked delivery to this number.",
  accepted:"Reply accepted by Twilio."
};

export default function SmsReplyForm({message,state,outgoing,refresh}:{
  message:SmsReply;state?:ReplyState;outgoing?:SmsReply;refresh:()=>void;
}){
  const [draft,setDraft]=useState<{text:string;previousId?:string}>();
  const [review,setReview]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const locked=state && ["sending","unknown","blocked"].includes(state.status);
  const stale=draft && draft.previousId!==state?.id;
  async function send(){
    if(!review || !draft || busy || locked || stale)return;
    setBusy(true);setError("");
    try {
      const response=await fetch("/api/notifications/sms/replies/send",{
        method:"POST",headers:{"Content-Type":"application/json","x-rydr-workspace":"live-beta"},
        body:JSON.stringify({phone:message.phone,id:message.id,text:draft.text,requestId:review,previousId:draft.previousId})
      });
      const result=await response.json();
      if(!response.ok){setError(result.error);return;}
      if(result.status==="accepted")setDraft(undefined);
      setError(notices[result.status]);
      setReview("");
    }catch{setError("Reply status uncertain. Check Twilio before retrying.");}
    finally{setBusy(false);refresh();}
  }
  return <div className="space-y-3">
    {outgoing && <div className="ml-4 rounded-2xl bg-indigo-50 p-3 text-sm text-indigo-950">
      <p className="mb-1 text-xs font-semibold">Latest reply · {outgoing.status}</p>
      <p className="whitespace-pre-wrap break-words">{outgoing.body}</p>
    </div>}
    {(error || state) && <p role="status" className="text-xs font-medium text-slate-700">{error || notices[state!.status]}</p>}
    {!draft ? <button disabled={!!locked} className="inline-flex items-center gap-2 rounded-full bg-indigo-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
      onClick={()=>{setError("");setDraft({text:"",previousId:state?.id});}}><Reply size={16}/>Reply</button> :
    <div className="space-y-3 rounded-2xl bg-slate-50 p-4">
      <p className="text-sm font-semibold">Reply to {message.phone}</p>
      {review ? <p className="whitespace-pre-wrap break-words rounded-xl bg-white p-3 text-sm">{smsBody(draft.text)}</p> :
        <textarea autoFocus aria-label="SMS reply" className="w-full rounded-xl border border-line bg-white p-3 text-sm" rows={3}
          placeholder="Write a reply…" maxLength={500} value={draft.text} onChange={e=>setDraft({...draft,text:e.target.value})}/>}
      <p className="text-xs text-slate-600">{draft.text.length}/500 · Respond to this conversation only. No promotions. SMS charges apply.</p>
      {stale && <p role="alert">Another reply was sent. Cancel and check the latest reply first.</p>}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <button disabled={busy||!!locked||!!stale||!draft.text.trim()} className="inline-flex items-center gap-2 rounded-full bg-indigo-700 px-4 py-2 font-semibold text-white disabled:opacity-50"
          onClick={()=>review?void send():setReview(crypto.randomUUID())}><Send size={14}/>{busy?"Sending…":review?"Send reply":"Review reply"}</button>
        {review && <button disabled={busy} onClick={()=>setReview("")}>Edit</button>}
        <button disabled={busy} onClick={()=>{setDraft(undefined);setReview("");setError("");}}>Cancel</button>
      </div>
    </div>}
  </div>;
}
