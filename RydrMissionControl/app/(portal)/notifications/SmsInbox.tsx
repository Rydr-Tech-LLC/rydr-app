"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Inbox, RefreshCw, Search, MessageCircle, ChevronDown, ArrowDownLeft, MailOpen, Mail, Trash2, X } from "lucide-react";
import type { SmsReply } from "@/lib/smsReplies";
import SmsReplyForm, {type ReplyState} from "./SmsReplyForm";
import type { Person } from "./RecipientPicker";

type Page={replies?:Record<string,ReplyState>;seen?:string[];removed?:string[];messages:SmsReply[];next:string|null};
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
  const [replies,setReplies]=useState<Record<string,ReplyState>>({});
  const [incoming,setIncoming]=useState<SmsReply[]>([]);
  const [sent,setSent]=useState<SmsReply[]>([]);
  const [next,setNext]=useState<string|null>(null);
  const [current,setCurrent]=useState("");
  const [query,setQuery]=useState("");
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState("");
  const [contextError,setContextError]=useState(false);
  const [updated,setUpdated]=useState(0);
  const [seen,setSeen]=useState<Set<string>>(new Set());
  const [saving,setSaving]=useState("");
  const changing=useRef(false);
  const version=useRef(0);
  const paged=useRef(false);
  async function update(m:SmsReply,action:"read"|"unread"|"delete"){
    if(changing.current) return;
    if(action==="delete" && !window.confirm("Remove this reply from the shared Mission Control inbox for everyone? The original remains in Twilio.")) return;
    changing.current=true;
    version.current++;
    setSaving(m.id);setError("");
    try{
      const res=await fetch("/api/notifications/sms/replies",{
        method:"POST",headers:{"Content-Type":"application/json","x-rydr-workspace":"live-beta"},
        body:JSON.stringify({id:m.id,action})
      });
      const result=await res.json();
      if(!res.ok || !result.saved) throw Error(result.error || "Inbox change was not saved.");
      if(action==="delete"){
        setIncoming(old=>old.filter(item=>item.id!==m.id));
        setCurrent(id=>id===m.id?"":id);
      }
      setSeen(old=>{
        const next=new Set(old);
        if(action==="read")next.add(m.id);else next.delete(m.id);
        return next;
      });
    }catch(e){setError(e instanceof Error?e.message:"Could not save changes. Refresh to check.");}
    finally{changing.current=false;setSaving("");}
  }
  const load=useCallback(async(page?:string)=>{
    if(changing.current)return;
    const requestVersion=version.current;
    setLoading(true);
    try{
      const result=await read(undefined,page);
      if(requestVersion!==version.current)return;
      const removed=new Set(result.removed);
      setSeen(new Set(result.seen));
      setReplies(result.replies??{});
      setCurrent(id=>removed.has(id)?"":id);
      setIncoming(old=>combine([...old,...result.messages]).filter(m=>!removed.has(m.id)));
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
  useEffect(()=>{onCount(incoming.filter(m=>!seen.has(m.id)).length);},[incoming,seen,onCount]);
  const name=(phone:string)=>{
    const names=new Set(contacts.filter(p=>p.phone===phone).map(p=>p.name));
    return names.size===1?[...names][0]:phone;
  };
  const term=query.trim().toLowerCase();
  const digits=term.replace(/\D/g,"");
  const matches=incoming.filter(m=>!term || name(m.phone).toLowerCase().includes(term) ||
    m.body.toLowerCase().includes(term) || (!!digits && m.phone.includes(digits)));
  const selected=matches.find(m=>m.id===current);
  const peer=selected?.phone;
  useEffect(()=>{
    if(!active||!peer||!/^\+[1-9]\d{6,14}$/.test(peer))return;
    const controller=new AbortController();
    setContextError(false);
    read(peer,undefined,controller.signal).then(result=>{if(!controller.signal.aborted)setSent(result.messages);})
      .catch(()=>{if(!controller.signal.aborted)setContextError(true);});
    return ()=>controller.abort();
  },[active,peer,updated]);
  const previous=selected && sent.filter(m=>m.phone===peer && m.at<=selected.at).sort((a,b)=>b.at-a.at)[0];
  if(!active)return null;
  return <section className="mc-panel !p-0 overflow-hidden" aria-label="Incoming text messages">
    <div className="sms-inbox-head flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
      <div className="flex items-center gap-3">
        <span className="rounded-2xl bg-white/20 p-3"><Inbox size={22}/></span>
        <div><h3 className="text-lg font-semibold">Incoming texts</h3>
          <p className="text-xs text-white/90">{updated?"Last checked "+time(updated):loading?"Checking Twilio…":"Ready to refresh"} · Updates every 30s</p>
        </div>
      </div>
      <button className="inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-xs font-semibold text-indigo-800" disabled={loading} onClick={()=>load()}>
        <RefreshCw size={14} className={loading?"motion-safe:animate-spin":""}/>Refresh
      </button>
    </div>
    {error&&<p role="alert" className="bg-amber-50 p-4 text-sm text-amber-900">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
      <div className="relative w-full sm:max-w-sm">
        <Search size={16} className="pointer-events-none absolute left-3 top-3 text-muted"/>
        <input type="search" aria-label="Search incoming texts" placeholder="Search name, number or message" value={query}
          onChange={e=>{setQuery(e.target.value);setCurrent("");}} className="w-full border !pl-10 pr-2 text-sm"/>
      </div>
      <span aria-live="polite" className="rounded-full bg-teal-50 px-3 py-1.5 text-xs font-semibold text-teal-800">{matches.length} {matches.length===1?"message":"messages"}</span>
    </div>
    <div className="max-h-[62vh] overflow-y-auto overscroll-contain">
      {matches.length>0 && <ul className="divide-y divide-slate-100">
        {matches.map(m=>{
          const isRead=seen.has(m.id);
          const expanded=m.id===current;
          const sender=name(m.phone);
          const known=sender!==m.phone;
          const initials=sender.split(/\s+/).slice(0,2).map(n=>n[0]).join("").toUpperCase();
          return <li key={m.id} className={expanded?"bg-indigo-50/60":""}>
            <button type="button" aria-expanded={expanded} aria-controls={"incoming-"+m.id}
              className="sms-inbox-row" onClick={()=>setCurrent(expanded?"":m.id)}>
              <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl text-sm font-bold ${known?"bg-violet-100 text-violet-800":"bg-teal-100 text-teal-800"}`}>
                {known?initials:<ArrowDownLeft size={19}/>}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="inline-flex min-w-0 items-center gap-2">
                    {!isRead && <span className="h-2 w-2 shrink-0 rounded-full bg-indigo-600" aria-label="Unread"/>}
                    <span className={isRead?"truncate text-sm text-slate-600":"truncate text-sm font-bold text-ink"}>{sender}</span>
                    {isRead && <span className="rounded-full bg-teal-50 px-2 py-1 text-xs text-teal-800">Read</span>}
                  </span>
                  <time className="text-xs text-slate-500">{time(m.at)}</time>
                </span>
                <span className="mt-1 block truncate text-sm text-slate-600">{expanded?(known?m.phone:"Incoming SMS"):content(m)}</span>
              </span>
              <ChevronDown className="shrink-0 text-violet-700" size={18}/>
            </button>
            <div id={"incoming-"+m.id} hidden={!expanded} className="px-4 pb-5 sm:pl-[76px] sm:pr-12">
              {expanded && <div className="space-y-4 rounded-2xl border border-indigo-100 bg-white p-5 shadow-sm">
                <p className="whitespace-pre-wrap break-words text-[15px] leading-6 text-ink">{content(m)}</p>
                {m.media>0&&<p className="text-xs text-muted">Attachments are available in Twilio.</p>}
                {previous&&<details className="border-t border-line pt-3">
                  <summary className="flex items-center justify-between gap-2 text-xs font-semibold text-indigo-700">Previous text from Rydr · {time(previous.at)}<ChevronDown size={15}/></summary>
                  <p className="mt-2 whitespace-pre-wrap break-words text-sm text-slate-600">{content(previous)}</p>
                </details>}
                {contextError&&<p className="text-xs text-amber-800">Previous sent text unavailable.</p>}
                <SmsReplyForm message={m} state={replies[m.id]} outgoing={sent.find(item=>item.phone===m.phone && item.id===replies[m.id]?.id)}
                  refresh={()=>{version.current++;void load();}}/>
                <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
                  <button disabled={!!saving} className="sms-template inline-flex items-center gap-1.5 disabled:opacity-50" onClick={()=>update(m,isRead?"unread":"read")}>
                    {isRead?<Mail size={15}/>:<MailOpen size={15}/>}{isRead?"Mark unread":"Mark read"}
                  </button>
                  <button disabled={!!saving} className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-800 disabled:opacity-50" onClick={()=>update(m,"delete")}>
                    <Trash2 size={15}/>Delete
                  </button>
                  <button className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-slate-600" onClick={()=>setCurrent("")}><X size={13}/>Close</button>
                </div>
              </div>}
            </div>
          </li>;
        })}
      </ul>}
      {!matches.length&&<div className="flex min-h-64 flex-col items-center justify-center gap-3 bg-gradient-to-br from-indigo-50 via-white to-rose-50 p-6 text-center">
        <MessageCircle className="rounded-2xl bg-violet-100 p-3 text-violet-700" size={52}/>
        <h3 className="font-semibold">{error?"Inbox unavailable":loading&&!updated?"Checking Twilio…":term?"No matching messages":"No incoming texts yet"}</h3>
        <p className="max-w-sm text-sm text-muted">{error?"Refresh to try again.":term?"Try another name, phone number or phrase.":"Replies will appear here, newest first. Select a message to read it in full."}</p>
      </div>}
      {next&&<button disabled={loading} onClick={()=>load(next)} className="m-4 text-sm font-semibold text-violet-700">Load earlier replies</button>}
    </div>
  </section>;
}
