"use client";

import "./sms.css";
import { Users, BadgeCheck, Send, MessageSquareText, TicketPercent, RefreshCw, Radio, ChevronDown, RotateCcw, Mail, History as HistoryIcon, Search } from "lucide-react";
import SmsConsent from "./SmsConsent";
import SmsInbox from "./SmsInbox";
import SmsPreview from "./SmsPreview";
import SmsInvitations from "./SmsInvitations";
import { useCallback, useEffect, useState } from "react";
import { useWorkspace } from "@/components/WorkspaceContext";
import { smsBody, smsLimit } from "@/lib/sms";

import RecipientPicker, {type Person} from "./RecipientPicker";
type Counts = Record<string, number>;
type History = { id: string; at: string; body: string; status: string; size: number; counts: Counts };
type Offer = { id: string; revision: number; title: string; copy: string; role: string; approvedOnly: boolean };
type Data = { promotions: Offer[]; recipients: Person[]; recent: History[]; sender: { ready: boolean; marketing?: boolean; message: string } };
const endpoint = "/api/notifications/sms";
const summary = (counts: Counts) => Object.entries(counts).map(([key, count]) => count + " " + key).join(" · ");
const field = "w-full rounded-xl border border-line bg-white p-3 text-sm";
const button = "sms-action";

export default function SmsComposer() {
  const workspace = useWorkspace();
  const [data, setData] = useState<Data>();
  const [view,setView] = useState(0);
  const [replyCount,setReplyCount] = useState(0);
  const [promo, setPromo] = useState(false);
  const [offerId, setOfferId] = useState("");
  const [role, setRole] = useState("");
  const [status, setStatus] = useState("approved");
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [resendNote,setResendNote] = useState("");
  const [notice, setNotice] = useState("");
  const [review, setReview] = useState("");
  const [refreshing,setRefreshing] = useState(false);
  const [drafts,setDrafts] = useState({beta:"",promo:""});
  const [onlyReady,setOnlyReady] = useState(false);
  const [historySearch,setHistorySearch] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const result = await fetch(endpoint, { cache: "no-store", headers: { "x-rydr-workspace": workspace } });
      if (!result.ok) throw Error();
      setData(await result.json());
    } catch { setError("Could not load SMS contacts. Refresh to try again."); }
    finally { setRefreshing(false); }
  }, [workspace]);
  useEffect(() => { void load(); }, [load]);
  const offer = promo ? data?.promotions?.find(item => item.id === offerId) : undefined;
  const directory = new Map<string, Person>();
  for (const person of data?.recipients ?? []) {
    if ((role && role !== person.role) || (status && status !== person.status)) continue;
    const key = person.phone ? [person.phone,person.role,person.name.toLowerCase()].join("|") : person.id;
    const prior = directory.get(key);
    if (!prior || (promo ? person.promo : person.beta)) directory.set(key,person);
  }
  const audience = [...directory.values()];
  const recipients = audience.filter(p => selected.includes(p.id) && (promo ? p.promo : p.beta));
  const unique = [...new Map(recipients.map(p => [p.phone, p])).values()];
  const draft = [offer?.copy, text.trim()].filter(Boolean).join(" ");
  const preview = draft ? smsBody(draft) : "";
  const opted = audience.filter(p=>promo?p.promo:p.beta);
  const eligible = new Set(opted.map(p=>p.phone)).size;
  const phoneCount = new Set(audience.map(p=>p.phone).filter(Boolean)).size;
  const senderReady = !!(data?.sender?.ready && (!promo || data.sender.marketing));
  const history = data?.recent.filter(row=>row.body.toLowerCase().includes(historySearch.trim().toLowerCase())) ?? [];
  const templates = promo ? [
    ["Offer details", "Open the Rydr app to check eligibility and offer details."],
    ["RydrBank", "Check RydrBank in the app for reward details."],
  ] : [
    ["Launch reminder", "The Live Beta starts January 11, 2027 at 9 AM Eastern. Get ready for your first ride!"],
    ["Approval", "You're approved for the Rydr Live Beta! Check your email for next steps."],
    ["Launch day", "The Rydr Live Beta is open! Sign in to the app to get started."],
  ];
  const canReview = data?.sender?.ready && unique.length && preview.length <= 600 &&
    (promo ? offer && data.sender.marketing : text.trim());
  async function resend(row:History, failedOnly:boolean) {
    if (busy || review || refreshing) return;
    if ((text.trim() || selected.length || offerId) && !window.confirm("Replace the current draft and recipient selection?")) return;
    setBusy(true); setError(""); setNotice(""); setResendNote("");
    try {
      const params=new URLSearchParams({resend:row.id,mode:failedOnly?"failed":"all"});
      const response=await fetch(endpoint+"?"+params,{cache:"no-store",headers:{"x-rydr-workspace":workspace}});
      const result=await response.json();
      if(!response.ok){setError(result.error);return;}
      const fresh:Data=result;
      const draft:{text:string;offerId:string;selected:string[];total:number}=result.draft;
      const promotion=fresh.promotions.find(item=>item.id===draft.offerId);
      setData(fresh);setPromo(!!promotion);setOfferId(draft.offerId);
      setRole(promotion?.role ?? "");setStatus(promotion?.approvedOnly?"approved":"");
      setText(draft.text);setSelected(draft.selected);setOnlyReady(true);
      const count=draft.selected.length;
      setResendNote((failedOnly?"Failed only":"Resend")+" · "+count+" of "+draft.total+" numbers restored. "+
        (failedOnly?"Only confirmed send failures were considered. ":"Previously accepted numbers may receive a duplicate. ")+
        "Blocked, uncertain and ineligible numbers are excluded. Review the message and recipients before sending.");
    } catch {setError("Could not reopen this message. Refresh history and try again.");}
    finally {
      setBusy(false);
      document.querySelector(".sms-studio")?.scrollIntoView({block:"start"});
    }
  }
  function changeKind(marketing: boolean) {
    setResendNote("");
    setDrafts({...drafts,[promo?"promo":"beta"]:text});
    setText(marketing?drafts.promo:drafts.beta);
    setPromo(marketing); setOfferId(""); setSelected([]); setRole(""); setStatus("approved"); setOnlyReady(false);
  }
  async function send() {
    if (!review || busy) return;
    setBusy(true); setError(""); setNotice(""); setResendNote("");
    try {
      const totals: Counts = {};
      for (let i = 0; i < unique.length; i += smsLimit) {
        const batch = unique.slice(i, i + smsLimit);
        const response = await fetch(endpoint, {
          method: "POST", headers: { "Content-Type": "application/json", "x-rydr-workspace": workspace },
          body: JSON.stringify({ text, id: i === 0 ? review : crypto.randomUUID(),
            promotionId: offer?.id, promotionRevision: offer?.revision,
            people: batch.map(({ id, revision }) => ({ id, revision })) }),
        });
        const result = await response.json();
        if (!response.ok) { setError(result.error); return; }
        for (const [key, value] of Object.entries(result.counts as Counts)) totals[key] = (totals[key] ?? 0) + value;
        setNotice(summary(totals));
        if ((totals.unknown || totals.failed) && i + smsLimit < unique.length) {
          setError("Remaining batches stopped. Check the results before sending again."); return;
        }
      }
      setText("");
    } catch { setError("Send result uncertain. Check SMS history and Twilio before retrying."); }
    finally { setReview(""); setSelected([]); await load(); setBusy(false); }
  }
  return <div className="sms-studio space-y-5" data-mode={promo?"promo":"beta"}>
    {error && <p role="alert" className="rounded-xl bg-red-50 p-4 text-red-800">{error}</p>}
    {notice && <p role="status" className="rounded-xl bg-slate-100 p-4">Twilio results · {notice}</p>}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><p className="mc-eyebrow">Live Beta · SMS</p><h2 className="mt-1 text-2xl font-bold tracking-tight text-ink">Text messages</h2></div>
      <div role="status" className={`inline-flex max-w-full items-center gap-2 rounded-2xl px-4 py-2 text-xs font-medium ${senderReady?"bg-emerald-50 text-emerald-800":"bg-amber-50 text-amber-900"}`}>
        <Radio size={16} className="shrink-0"/><span>{data?.sender.message || "Checking Twilio…"}</span>
        <button aria-label="Refresh Twilio status" title="Refresh status" disabled={busy||refreshing||!!review} className="rounded-full bg-white p-2 shadow-sm" onClick={() => { setSelected([]); setError(""); void load(); }}><RefreshCw size={14} className={refreshing?"motion-safe:animate-spin":""}/></button>
      </div>
    </div>
    <div className="flex flex-wrap gap-2 border-b border-line" aria-label="SMS views">
      {["Compose","Inbox","SMS Consent"].map((label,i)=><button key={label} aria-pressed={view===i} onClick={()=>setView(i)}
        className={`flex items-center gap-2 border-b-[3px] px-4 py-3 text-sm font-semibold ${view===i?"border-fuchsia-600 text-fuchsia-800":"border-transparent text-slate-500"}`}>
        {i===2?<BadgeCheck size={17}/>:i?<Mail size={17}/>:<MessageSquareText size={17}/>}{label}
        {i===1 && replyCount>0 && <span className="rounded-full bg-teal-100 px-2 text-xs text-teal-800" title="Incoming messages loaded">{replyCount}</span>}
      </button>)}
    </div>
    <SmsInbox active={view===1} contacts={data?.recipients??[]} onCount={setReplyCount}/>
    {view===2 && <SmsConsent onChange={()=>{setSelected([]);setReview("");void load();}}/>}
    <div hidden={view!==0} className="space-y-5">
    {resendNote && <p role="status" className="rounded-xl bg-indigo-50 p-4 text-sm text-indigo-900">{resendNote}</p>}
    <div className="grid grid-cols-3 gap-2 sm:gap-4" aria-live="polite">
      {[
        {label:"Phone numbers",value:phoneCount,Icon:Users,color:"bg-blue-50 text-blue-800"},
        {label:promo?"Promo opt-ins":"Beta opt-ins",value:eligible,Icon:BadgeCheck,color:"bg-teal-50 text-teal-800"},
        {label:"Selected",value:unique.length,Icon:Send,color:promo?"bg-rose-50 text-rose-800":"bg-violet-50 text-violet-800"},
      ].map(({label,value,Icon,color})=><div key={label} className={"sms-stat "+color}>
        <Icon size={35} className="rounded-xl bg-white/80 p-2 shadow-sm"/><div><strong key={value}>{data?value:"—"}</strong><small>{label}</small></div>
      </div>)}
    </div>
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.25fr)_minmax(310px,1fr)]">
      <fieldset disabled={!!review || busy} className="mc-panel relative z-10 min-w-0 space-y-5 !overflow-visible">
        <div className="grid grid-cols-2 gap-1 rounded-2xl bg-slate-100 p-1">
          <button className="sms-mode" aria-pressed={!promo} onClick={() => promo && changeKind(false)}><MessageSquareText size={17}/>Beta update</button>
          <button className="sms-mode" aria-pressed={promo} onClick={() => !promo && changeKind(true)}><TicketPercent size={18}/>Promotion</button>
        </div>
        {promo && <div className="space-y-2">
          <label className="block text-sm font-semibold">Active promotion
            <select className={field + " mt-2"} value={offerId} onChange={e => {
              const next = data?.promotions.find(item => item.id === e.target.value);
              setOfferId(e.target.value); setRole(next?.role ?? ""); setStatus("approved"); setSelected([]);
            }}>
              <option value="">{data?.promotions?.length ? "Choose a promotion" : "No eligible active promotions"}</option>
              {data?.promotions?.map(item => <option key={item.id} value={item.id}>{item.title} · {item.role}s</option>)}
            </select>
          </label>
          <p className="text-xs leading-5 text-muted">Only active offers for all or beta participants appear. Selecting one adds its title, code if applicable, and expiration. Sending a text does not issue a reward.</p>
          {!data?.sender?.marketing && <p className="text-xs text-amber-800">Sending requires Twilio approval for marketing.</p>}
        </div>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-ink">Recipients</h3>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600">
            <input type="checkbox" className="accent-teal-600" checked={onlyReady} onChange={e=>setOnlyReady(e.target.checked)}/>Opted in only
          </label>
        </div>
        <div className="grid grid-cols-3 gap-1 rounded-xl border border-slate-200 p-1">
          {[["","All roles"],["rider","Riders"],["driver","Drivers"]].map(([key,label])=>
            <button key={key} className="sms-role" disabled={!!offer} aria-pressed={role===key} onClick={()=>{if(role!==key){setRole(key);setSelected([]);}}}>{label}</button>)}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted">Waitlist &amp; app accounts</span>
          <select disabled={offer?.approvedOnly} aria-label="Application status" className="min-w-0 rounded-xl border border-line px-3 text-sm" value={status} onChange={e => { setStatus(e.target.value); setSelected([]); }}>
            <option value="approved">Approved</option><option value="pending">Pending</option><option value="">All statuses</option><option value="rejected">Rejected</option><option value="inactive">Inactive</option>
          </select>
        </div>
        <RecipientPicker key={[role,status,offerId,promo,review].join(":")} people={onlyReady?opted:audience} selected={selected} promo={promo} change={setSelected}/>
        {data && !eligible && <p className="rounded-xl bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-900">No {promo?"marketing":"beta"} opt-ins in this group. You can still search contacts and draft a message.</p>}
        <div className="space-y-3 border-t border-slate-100 pt-5">
          <div className="flex items-center justify-between"><label htmlFor="sms-text" className="font-semibold text-ink">{promo?"Offer note (optional)":"Message"}</label><span className="text-xs tabular-nums text-muted">{text.length} / 500</span></div>
          <div className="flex flex-wrap gap-2">{templates.map(([label,copy])=>
            <button key={label} className="sms-template" title={copy} disabled={text.length+copy.length+(text?1:0)>500}
              onClick={()=>{setText([text.trim(),copy].filter(Boolean).join(" "));document.getElementById("sms-text")?.focus();}}>+ {label}</button>)}</div>
          <textarea id="sms-text" className={field+" resize-y leading-relaxed"} rows={4} maxLength={500} value={text} onChange={e=>setText(e.target.value)} placeholder={promo?"Add details or restrictions…":"Write an update or choose a template…"} />
          <p className="text-xs text-muted">Rydr and the STOP instructions are added automatically.</p>
        </div>
      </fieldset>
      <section className="mc-panel space-y-4 !p-3 lg:sticky lg:top-4">
        <SmsPreview body={preview} promo={promo} selected={unique.length} ready={senderReady} eligible={eligible} review={!!review}/>
        <p className="px-2 text-xs leading-5 text-muted">Twilio charges by segment. Long texts and emoji may cost more. Each number receives one copy.</p>
        {preview.length > 600 && <p role="alert">Shorten the message to 600 characters or fewer.</p>}
        {unique.length > smsLimit && <p className="text-xs text-muted">Keep this tab open for all {Math.ceil(unique.length / smsLimit)} batches of up to {smsLimit} texts.</p>}
        {review ? <>
          <ul className="max-h-44 overflow-auto text-sm">{recipients.map(p => <li key={p.id}>{p.name} · {p.role} · •••• {p.ending}</li>)}</ul>
          <button className={button} disabled={busy} onClick={send}>{busy ? "Sending…" : `Send to ${unique.length} now`}</button>
          <button className="ml-4 text-sm" disabled={busy} onClick={() => setReview("")}>Edit</button>
        </> : <button className={button} disabled={!canReview || busy} onClick={() => setReview(crypto.randomUUID())}>Review SMS ({unique.length})</button>}
      </section>
    </div>
    <details className="mc-panel !p-5">
      <summary className="flex items-center gap-3 font-semibold"><Mail size={20} className="text-fuchsia-700"/>Email invitations for SMS opt-in<ChevronDown className="ml-auto" size={18}/></summary>
      <div className="mt-4"><SmsInvitations/></div>
    </details>
    <section className="mc-panel space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="flex items-center gap-2 font-semibold"><HistoryIcon size={18} className="text-indigo-600"/>Recent SMS sends</h2>
      <label className="relative"><Search size={15} className="absolute left-3 top-3 text-slate-400"/><input type="search" className="border !pl-9 pr-3 text-sm" placeholder="Find a message" aria-label="Search SMS history" value={historySearch} onChange={e=>setHistorySearch(e.target.value)}/></label></div>
      <p className="text-xs text-muted">Accepted means Twilio received the request. Check Twilio for final delivery. Check unknown results before resending.</p>
      {!history.length && <p className="text-sm text-muted">{historySearch?"No messages match your search.":"No SMS sends yet."}</p>}
      {history.map(row => <article key={row.id} className="border-t border-line py-3 text-sm">
        <p className="text-xs text-muted">{new Date(row.at).toLocaleString()} · {row.size} numbers · {row.status} · {summary(row.counts)}</p>
        <p className="mt-2 break-words">{row.body}</p>
        {row.status==="completed" && <div className="mt-3 flex flex-wrap items-center gap-3">
          <button className="sms-template inline-flex items-center gap-2 disabled:opacity-50" disabled={busy||refreshing||!!review} onClick={()=>resend(row,false)}>
            <RotateCcw size={14}/>Resend
          </button>
          {row.counts.failed>0 && <button className="rounded-full bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 disabled:opacity-50" disabled={busy||refreshing||!!review} onClick={()=>resend(row,true)}>
            Resend failed only ({row.counts.failed})
          </button>}
          <span className="text-xs text-muted">Opens an editable draft</span>
        </div>}
      </article>)}
    </section>
    </div>
  </div>;
}
