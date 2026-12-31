"use client";
import { useEffect, useRef, useState } from "react";
import { Check, Search, X, UserRound } from "lucide-react";
import { matchesContact } from "@/lib/sms";

export type Person = {
  id:string; source:string; revision:string; name:string; role:string; phone:string;
  ending:string; status:string; beta:boolean; promo:boolean;
};

function Highlight({name,query}:{name:string;query:string}) {
  const q = query.trim().replace(/\s+/g," ").toLowerCase();
  if (!q) return <>{name}</>;
  return <>{name.split(" ").map((part,i,parts)=>{
    const hit = parts.slice(i).join(" ").toLowerCase().startsWith(q);
    return <span key={i}>{i>0 && " "}{hit ? <><strong className="font-extrabold text-fuchsia-800">{part.slice(0,q.length)}</strong>{part.slice(q.length)}</> : part}</span>;
  })}</>;
}

export default function RecipientPicker({people,selected,change,promo}:{
  people:Person[];selected:string[];change:(ids:string[])=>void;promo:boolean;
}) {
  const [query,setQuery]=useState("");
  const [open,setOpen]=useState(false);
  const [active,setActive]=useState(0);
  const list=useRef<HTMLDivElement>(null);
  const input=useRef<HTMLInputElement>(null);
  const eligible=(p:Person)=>promo?p.promo:p.beta;
  const matches=people.filter(p=>matchesContact(p.name,p.phone,query))
    .sort((a,b)=>a.name.localeCompare(b.name)||a.role.localeCompare(b.role));
  const ready=matches.filter(eligible);
  const chosen=people.filter(p=>selected.includes(p.id));
  function toggle(p:Person){
    if(!eligible(p)) return;
    change(selected.includes(p.id)?selected.filter(id=>id!==p.id):[...selected,p.id]);
  }
  useEffect(()=>{if(open)list.current?.children[active]?.scrollIntoView({block:"nearest"});},[active,open]);
  return <div className="space-y-3">
    <div className="relative" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setOpen(false);}}>
      <div className="relative">
        <Search size={17} className="pointer-events-none absolute left-4 top-4 text-slate-400"/>
        <input ref={input} aria-label="Search recipients" role="combobox" aria-autocomplete="list" aria-expanded={open}
          aria-controls="sms-results" aria-activedescendant={open&&matches[active]?"sms-row-"+active:undefined}
          autoComplete="off" className="h-12 w-full rounded-2xl border border-slate-200 bg-slate-50 !pl-11 !pr-10 text-sm focus:bg-white focus:outline-fuchsia-500"
          placeholder="Search by name or phone number" value={query}
          onFocus={()=>setOpen(true)} onClick={()=>setOpen(true)}
          onChange={e=>{setQuery(e.target.value);setOpen(true);setActive(0);}}
          onKeyDown={e=>{
            if(e.key==="Escape")setOpen(false);
            if(e.key==="ArrowDown"||e.key==="ArrowUp"){
              e.preventDefault();setOpen(true);
              setActive(Math.max(0,Math.min(matches.length-1,active+(e.key==="ArrowDown"?1:-1))));
            }
            if(e.key==="Enter"&&open&&matches[active]){e.preventDefault();toggle(matches[active]);}
          }}/>
        {query && <button aria-label="Clear search" className="absolute right-3 top-4" onClick={()=>{setQuery("");setActive(0);input.current?.focus();}}><X size={16}/></button>}
      </div>
      {open && <div className="absolute inset-x-0 top-full z-30 mt-2 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
        onMouseDown={e=>e.preventDefault()}>
        <div className="flex items-center justify-between bg-slate-50 px-4 py-3 text-xs text-muted">
          <span role="status">{matches.length} matches · {ready.length} eligible</span>
          <button disabled={!ready.length} className="font-semibold text-fuchsia-800 disabled:text-slate-400" onClick={()=>{change([...new Set([...selected,...ready.map(p=>p.id)])]);setOpen(false);}}>Select all eligible</button>
        </div>
        <div ref={list} id="sms-results" role="listbox" aria-multiselectable="true" className="max-h-64 overflow-y-auto overscroll-contain">
          {matches.map((p,i)=><div key={p.id} role="option" id={"sms-row-"+i} aria-selected={selected.includes(p.id)} aria-disabled={!eligible(p)}
            onClick={()=>toggle(p)} className={`flex items-center gap-3 px-4 py-3 text-sm ${active===i?"bg-fuchsia-50":"hover:bg-slate-50"} ${eligible(p)?"cursor-pointer":"cursor-default"}`}>
            <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${p.role==="driver"?"bg-violet-100 text-violet-800":"bg-blue-100 text-blue-800"}`}>
              {selected.includes(p.id)?<Check size={16}/>:p.name.split(" ").map(n=>n[0]).slice(0,2).join("")||<UserRound size={16}/>}
            </span>
            <div className="min-w-0 flex-1"><div className="break-words font-normal"><Highlight name={p.name} query={query}/></div>
              <div className="text-xs capitalize text-muted">{p.role} · {p.source==="betaWaitlist"?"Waitlist":"Account"} · {p.status}{p.ending && " · •••• "+p.ending}</div></div>
            <span className={`max-w-24 text-right text-[11px] font-medium ${eligible(p)?"text-emerald-700":"text-slate-500"}`}>
              {eligible(p)?selected.includes(p.id)?"Selected":"Opted in":!p.phone?"No US number":!["approved","pending"].includes(p.status)?"Unavailable":"No active opt-in"}
            </span>
          </div>)}
          {!matches.length&&<p className="p-5 text-sm text-muted">No matches. Try another name, number or filter.</p>}
        </div>
      </div>}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <button className="font-semibold text-fuchsia-800 disabled:text-slate-500" disabled={!ready.length} onClick={()=>change([...new Set([...selected,...ready.map(p=>p.id)])])}>Select all eligible ({ready.length})</button>
      <button className="text-muted" disabled={!selected.length} onClick={()=>change([])}>Clear selection</button>
    </div>
    {!!chosen.length && <div className="flex max-h-32 flex-wrap gap-2 overflow-auto">{chosen.map(p=><button key={p.id}
      className="flex items-center gap-1 rounded-full bg-fuchsia-50 px-3 py-1.5 text-xs text-fuchsia-900" onClick={()=>toggle(p)}>{p.name} · {p.ending}<X size={12}/></button>)}</div>}
  </div>;
}
