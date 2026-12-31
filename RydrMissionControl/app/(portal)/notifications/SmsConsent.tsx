"use client";
import {useEffect,useState} from "react";
import {verbalScript, type groupedConsent} from "@/lib/sms";

type Row = ReturnType<typeof groupedConsent> & {id:string;revision:string};
const date = (ms:number|null)=>ms ? new Date(ms).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"}) : "";
const filters = ["All","Opted in","Awaiting consent","Opted out","Email sent"];
const colors = ["bg-indigo-50 text-indigo-800","bg-teal-50 text-teal-800","bg-amber-50 text-amber-900","bg-rose-50 text-rose-800","bg-violet-50 text-violet-800"];
function matches(row:Row,filter:string){
  return filter==="All" || row.status===filter || (filter==="Email sent" && row.invitation==="Sent");
}

export default function SmsConsent({onChange}:{onChange:()=>void}){
  const [edit,setEdit]=useState<{row:Row;action:"verbal"|"stop"}>();
  const [notice,setNotice]=useState("");
  const [rows,setRows]=useState<Row[]>();
  const [filter,setFilter]=useState("All");
  const [query,setQuery]=useState("");
  const [revision,refresh]=useState(0);
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    setFailed(false);
    setRows(undefined);
    fetch("/api/notifications/sms/consent",{headers:{"x-rydr-workspace":"live-beta"},cache:"no-store",signal:controller.signal})
      .then(res=>{if(!res.ok)throw Error();return res.json();})
      .then(data=>{if(!controller.signal.aborted)setRows(data);})
      .catch(()=>{if(!controller.signal.aborted)setFailed(true);});
    return ()=>controller.abort();
  },[revision]);
  const term=query.trim().toLowerCase();
  const digits=term.replace(/\D/g,"");
  const visible=rows?.filter(r=>matches(r,filter) && (r.name.toLowerCase().includes(term)||r.role.includes(term)||(digits && r.phone.includes(digits))));
  return <section className="mc-panel space-y-5">
    <div className="sms-inbox-head flex items-center justify-between gap-3 rounded-2xl p-5">
      <div><h3 className="text-lg font-semibold">SMS Consent</h3>
        <p className="text-sm">Approved Live Beta members · One row per matching email and phone</p></div>
      <button className="rounded-full bg-white px-4 py-2 text-sm font-semibold text-indigo-800" onClick={()=>refresh(v=>v+1)}>Refresh</button>
    </div>
    {notice && <p role="status" className="rounded-xl bg-teal-50 p-3 text-teal-900">{notice}</p>}
    {edit && <ConsentForm {...edit} cancel={()=>setEdit(undefined)} saved={()=>{
      setNotice(edit.action==="stop"?"All Mission Control texts blocked for "+edit.row.phone:"Beta consent recorded for "+edit.row.name);
      setEdit(undefined);refresh(n=>n+1);onChange();
    }}/>}
    {failed ? <p role="alert">Couldn’t load consent records. Try refreshing.</p> : !rows ? <p>Loading consent records…</p> : <>
      <div className="flex flex-wrap gap-3">{filters.map((label,i)=>
        <button key={label} aria-pressed={filter===label} onClick={()=>setFilter(label)}
          className={colors[i]+" flex-1 rounded-xl p-3 text-left text-xs font-semibold aria-pressed:ring-2 aria-pressed:ring-indigo-500"}>
          {label}<span className="block text-2xl">{rows.filter(row=>matches(row,label)).length}</span>
        </button>)}</div>
      <input type="search" aria-label="Search consent records" placeholder="Search name, phone or role" value={query} onChange={e=>setQuery(e.target.value)} className="w-full rounded-xl border border-line p-3 text-sm"/>
      <div className="max-h-[55vh] overflow-auto">
        <table className="w-full text-left text-sm">
          <thead className="sticky top-0 bg-slate-50 text-xs text-slate-600"><tr>{["Member","SMS status","Consent details","Email invitation","Actions"].map(label=><th key={label} className="p-3">{label}</th>)}</tr></thead>
          <tbody>{visible?.map(row=><tr key={row.id} className="border-b border-line">
            <td className="p-3"><strong>{row.name}</strong><div className="text-xs capitalize text-muted">{row.role} · {row.phone || "No valid number"}</div></td>
            <td className="p-3"><span className={"whitespace-nowrap rounded-full px-3 py-1 text-xs font-semibold "+colors[filters.indexOf(row.status)]}>{row.status}</span></td>
            <td className="p-3">{row.choices.map(c=><div key={c.label+c.source+c.at}>{c.label}<div className="text-xs text-muted">{[date(c.at),c.source].filter(Boolean).join(" · ")}</div></div>)}{!row.choices.length && (date(row.stoppedAt)||"—")}</td>
            <td className="p-3">{row.invitation}<div className="text-xs text-muted">{date(row.invitedAt)}</div></td>
            <td className="p-3">
              {row.phone && row.status!=="Opted out" && <div className="flex flex-wrap gap-2">
                {!row.betaComplete && <button className="rounded-lg bg-indigo-50 px-3 py-2 font-semibold text-indigo-800" onClick={()=>{setNotice("");setEdit({row,action:"verbal"});}}>Verbal opt-in</button>}
                <button className="rounded-lg bg-rose-50 px-3 py-2 font-semibold text-rose-800" onClick={()=>{setNotice("");setEdit({row,action:"stop"});}}>Opt out</button>
              </div>}
            </td>
          </tr>)}</tbody>
        </table>
        {!visible?.length && <p className="p-5 text-center text-muted">No matching members</p>}
      </div>
      <p className="text-xs text-muted">Sent means the email provider accepted the invitation. SMS status reflects preferences recorded in Rydr.</p>
    </>}
  </section>;
}

function ConsentForm({row,action,cancel,saved}:{row:Row;action:"verbal"|"stop";cancel:()=>void;saved:()=>void}){
  const verbal=action==="verbal";
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [now]=useState(()=>new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,16));
  return <dialog ref={el=>{if(el && !el.open)el.showModal();}} onCancel={e=>{e.preventDefault();if(!busy)cancel();}}
    className="m-auto w-[92vw] max-w-lg rounded-3xl p-6 text-slate-900 shadow-xl backdrop:bg-slate-900/50">
    <form onSubmit={async e=>{
      e.preventDefault();
      const fields=new FormData(e.currentTarget);
      setBusy(true);setError("");
      try {
        const response=await fetch("/api/notifications/sms/consent",{method:"POST",
          headers:{"x-rydr-workspace":"live-beta","Content-Type":"application/json"},
          body:JSON.stringify({id:row.id,revision:row.revision,phone:row.phone,action,channel:fields.get("channel"),
            at:new Date(String(fields.get("at"))).getTime(),confirmed:fields.has("confirmed")})});
        if (!response.ok) {setError((await response.json()).error || "Refresh and try again.");return;}
        saved();
      } catch {setError("Could not confirm the change. Refresh before retrying.");}
      finally {setBusy(false);}
    }}>
      <fieldset disabled={busy} className="space-y-4 text-sm">
        <h3 className="text-xl font-bold">{verbal?"Record verbal opt-in":"Opt out of all texts"}</h3>
        <p className="font-semibold">{row.name} · {row.role} · {row.phone}</p>
        {row.role.includes("&") && <p className="font-semibold text-indigo-800">Applies to both rider and driver applications.</p>}
        {verbal ? <div className="space-y-2 rounded-xl bg-indigo-50 p-4"><strong>Read aloud · Beta updates only</strong><p>{verbalScript}</p></div> :
          <p className="rounded-xl bg-rose-50 p-4">This blocks future beta and promotional texts from Mission Control for every contact using this number. Staff cannot undo this with a verbal opt-in.</p>}
        <label className="block">Request method
          <select name="channel" required defaultValue="" className="block w-full rounded-lg border p-2">
            <option value="" disabled>Choose a method</option>
            <option value="phone">Phone call</option><option value="in person">In person</option>
            {!verbal && <><option value="text">Text message</option><option value="email">Email</option></>}
          </select>
        </label>
        <label className="block">Date and time of request (local)
          <input className="block w-full rounded-lg border p-2" type="datetime-local" name="at" defaultValue={now} required/>
        </label>
        <label className="flex items-start gap-3"><input type="checkbox" name="confirmed" required className="mt-1"/>
          {verbal?"I read the script and the member explicitly agreed to beta texts at this number.":"The member asked to stop texts at this number."}</label>
        <p className="text-xs text-slate-600">Your staff ID and the request will be logged. Saving sends no message.</p>
        {error && <p role="alert" className="text-rose-800">{error}</p>}
        <div className="flex justify-end gap-4">
          <button type="button" onClick={cancel}>Cancel</button>
          <button type="submit" className={"rounded-xl px-4 py-3 font-semibold text-white "+(verbal?"bg-indigo-700":"bg-rose-700")}>{busy?"Saving…":verbal?"Save beta consent":"Block all texts"}</button>
        </div>
      </fieldset>
    </form>
  </dialog>;
}
