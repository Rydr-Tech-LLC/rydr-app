"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Inbox, RefreshCw, Search, MessageCircle } from "lucide-react";
import type { SmsReply } from "@/lib/smsReplies";
import type { Person } from "./RecipientPicker";

type Page={messages:SmsReply[];next:string|null};
const time=(at:number)=>new Date(at).toLocaleString("en-US",{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
const combine=(messages:SmsReply[])=>[...new Map(messages.map(m=>[m.id,m])).values()].sort((a,b)=>b.at-a.at);
const content=(m:SmsReply)=>m.body || (m.media?"Media message":"Message content unavailable");

async function read(peer?:string,page?:string,signal?:AbortSignal):Promise<Page>{
  const response=await fetch("/api/notifications/sms/replies",{
    method:"POST", cache:"no-store", signal, headers:{"Content-Type":"application/json","x-rydr-workspace":"live-beta"},
    body:JSON.stringify({peer,page}),
  });
  const data=await response.json();
  if(!response.ok)throw Error(data.error);
  return data;
}

export default function SmsInbox({contacts,active,onCount}:{contacts:Person[];active:boolean;onCount:(count:number)=>void}){
  const [incoming,setIncoming]=useState<SmsReply[]>([]);
  const [sent,setSent]=useState<SmsReply[]>([]);
  const [next,setNext]=useState<string|null>(null);
  const [current,setCurrent]=useState("");
  const [query,setQuery]=useState("");
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState("");
  const [contextError,setContextError]=useState(false);
  const [updated,setUpdated]=useState(0);
  const paged=useRef(false);
  const load=useCallback(async(page?:string)=>{
    setLoading(true);
    try{
      const result=await read(undefined,page);
      setIncoming(old=>combine([...old,...result.messages]));
      if(page) paged.current=true;
      if(page||!paged.current)setNext(result.next);
      setUpdated(Date.now());setError("");
    }catch(e){setError(e instanceof Error?e.message:"Could not refresh replies.");}
    finally{setLoading(false);}
  },[]);
  useEffect(()=>{
    void load();
    const id=setInterval(()=>{if(document.visibilityState==="visible") void load();},30000);
    return ()=>clearInterval(id);
  },[load]);
  useEffect(()=>{onCount(incoming.length);},[incoming,onCount]);
  const name=(phone:string)=>{
    const names=new Set(contacts.filter(p=>p.phone===phone).map(p=>p.name));
    return names.size===1?[...names][0]:phone;
  };
  const term=query.trim().toLowerCase();
  const latest=new Map<string,SmsReply>();
  for(const msg of incoming) {
    if(latest.has(msg.phone))continue;
    if(!term || name(msg.phone).toLowerCase().includes(term) || msg.body.toLowerCase().includes(term) ||
      (term.match(/\d/)&&msg.phone.includes(term.replace(/\D/g,"")))) latest.set(msg.phone,msg);
  }
  const peer=latest.has(current)?current:[...latest.keys()][0];
  useEffect(()=>{
    if(!active||!peer||!/^\+[1-9]\d{6,14}$/.test(peer))return;
    const controller=new AbortController();
    setContextError(false);
    read(peer,undefined,controller.signal).then(result=>{if(!controller.signal.aborted)setSent(result.messages);})
      .catch(()=>{if(!controller.signal.aborted)setContextError(true);});
    return ()=>controller.abort();
  },[active,peer,updated]);
  const thread=combine([...incoming,...sent].filter(m=>m.phone===peer));
  if(!active)return null;
  return <section className="mc-panel !p-0 overflow-hidden">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line p-5">
      <div><h3 className="flex items-center gap-2 font-semibold"><Inbox size={19} className="text-violet-600"/>Replies</h3>
        <p className="mt-1 text-xs text-muted">Checks every 30 seconds while this page is visible. {updated? "Last checked "+time(updated):""}</p></div>
      <button className="sms-template inline-flex items-center gap-2" disabled={loading} onClick={()=>load()}><RefreshCw size={14} className={loading?"animate-spin":""}/>Refresh</button>
    </div>
    {error&&<p role="alert" className="bg-amber-50 p-4 text-sm text-amber-900">{error}</p>}
    <div className="grid md:grid-cols-[minmax(255px,35%)_1fr]">
      <div className="min-w-0 border-r border-line">
        <label className="relative block p-4"><Search size={15} className="absolute left-7 top-7 text-muted"/>
          <input type="search" aria-label="Search replies" placeholder="Name, number or reply" value={query} onChange={e=>setQuery(e.target.value)} className="w-full border !pl-9 pr-2 text-sm"/></label>
        <div className="max-h-56 overflow-auto md:max-h-[460px]">
          {[...latest].map(([phone,m])=><button key={phone} aria-pressed={peer===phone} onClick={()=>setCurrent(phone)}
            className={`w-full border-l-4 px-4 py-4 text-left ${peer===phone?"border-violet-600 bg-violet-50":"border-transparent hover:bg-slate-50"}`}>
            <span className="flex items-center justify-between gap-2"><strong className="truncate text-sm">{name(phone)}</strong><small className="shrink-0 text-[10px] text-muted">{time(m.at)}</small></span>
            <span className="mt-1 block truncate text-xs text-muted">{content(m)}</span>
          </button>)}
          {!latest.size&&<p className="px-5 pb-5 text-sm text-muted">{loading?"Checking Twilio…":term?"No matching replies.":error?"Inbox unavailable.":"No conversations yet."}</p>}
        </div>
        {next&&<button disabled={loading} onClick={()=>load(next)} className="m-4 text-sm font-semibold text-violet-700">Load earlier replies</button>}
      </div>
      <div className="min-w-0 bg-gradient-to-br from-indigo-50 via-white to-rose-50 p-5">
        {peer?<><h3 className="font-semibold">{name(peer)}</h3>
          <p className="mb-4 text-xs text-muted">{peer} · Newest first · Times shown in your time zone</p>
          {contextError&&<p className="text-sm text-amber-800">Sent messages could not be loaded.</p>}
          <div className="max-h-[460px] space-y-4 overflow-auto">
            {thread.map(m=><div key={m.id} className={`w-fit max-w-[90%] ${m.incoming?"":"ml-auto"}`}>
              <p className={`whitespace-pre-wrap break-words rounded-2xl px-4 py-3 text-sm shadow-sm ${m.incoming?"rounded-bl-sm border border-indigo-100 bg-white":"rounded-br-sm bg-indigo-700 text-white"}`}>{content(m)}</p>
              <p className="mt-1 text-[11px] text-muted">{m.incoming?"Received":"Rydr · "+m.status} · {time(m.at)}</p>
            </div>)}
          </div></>:<div className="flex min-h-72 flex-col items-center justify-center gap-3 text-center">
            <MessageCircle className="rounded-2xl bg-violet-100 p-3 text-violet-700" size={52}/>
            <h3 className="font-semibold">{term?"Search your inbox":"Customer replies will appear here"}</h3>
            <p className="max-w-xs text-sm text-muted">Select a conversation to see incoming texts alongside recent messages from Rydr.</p>
          </div>}
      </div>
    </div>
  </section>;
}
