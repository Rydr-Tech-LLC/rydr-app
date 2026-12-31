"use client";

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
const button = "rounded-xl bg-ink px-5 py-3 text-sm font-semibold text-white disabled:opacity-50";

export default function SmsComposer() {
  const workspace = useWorkspace();
  const [data, setData] = useState<Data>();
  const [promo, setPromo] = useState(false);
  const [offerId, setOfferId] = useState("");
  const [role, setRole] = useState("");
  const [status, setStatus] = useState("approved");
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [review, setReview] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const result = await fetch(endpoint, { cache: "no-store", headers: { "x-rydr-workspace": workspace } });
      if (!result.ok) throw Error();
      setData(await result.json());
    } catch { setError("Could not load SMS contacts. Refresh to try again."); }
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
  const preview = smsBody([offer?.copy, text.trim()].filter(Boolean).join(" ") || "Your message…");
  const canReview = data?.sender?.ready && unique.length && preview.length <= 600 &&
    (promo ? offer && data.sender.marketing : text.trim());
  function changeKind(marketing: boolean) {
    setPromo(marketing); setOfferId(""); setSelected([]); setRole(""); setStatus("approved"); setText("");
  }
  async function send() {
    if (!review || busy) return;
    setBusy(true); setError(""); setNotice("");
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
  return <div className="space-y-5">
    {error && <p role="alert" className="rounded-xl bg-red-50 p-4 text-red-800">{error}</p>}
    {notice && <p role="status" className="rounded-xl bg-slate-100 p-4">Twilio results · {notice}</p>}
    {data && <div role="status" className={`flex flex-wrap items-center justify-between gap-3 rounded-xl p-4 text-sm ${data.sender?.ready ? "bg-emerald-50 text-emerald-900" : "bg-amber-50 text-amber-900"}`}>
      <span>{data.sender?.message || "Checking Twilio…"}</span>
      <button disabled={busy} className="font-semibold underline" onClick={() => { setReview(""); setSelected([]); setError(""); void load(); }}>Refresh status</button>
    </div>}
    <div className="grid items-start gap-5 lg:grid-cols-2">
      <fieldset disabled={!!review || busy} className="mc-panel relative z-10 min-w-0 space-y-4 !overflow-visible">
        <div className="mc-segment w-fit">
          <button aria-pressed={!promo} onClick={() => promo && changeKind(false)}>Beta update</button>
          <button aria-pressed={promo} onClick={() => !promo && changeKind(true)}>Promotion</button>
        </div>
        {promo && <div className="space-y-2">
          <label className="block text-sm font-semibold">Active promotion
            <select className={field + " mt-2"} value={offerId} onChange={e => {
              const next = data?.promotions.find(item => item.id === e.target.value);
              setOfferId(e.target.value); setRole(next?.role ?? ""); setStatus("approved"); setSelected([]); setText("");
            }}>
              <option value="">{data?.promotions?.length ? "Choose a promotion" : "No eligible active promotions"}</option>
              {data?.promotions?.map(item => <option key={item.id} value={item.id}>{item.title} · {item.role}s</option>)}
            </select>
          </label>
          <p className="text-xs leading-5 text-muted">Only active offers for all or beta participants appear. Selecting one adds its title, code if applicable, and expiration. Sending a text does not issue a reward.</p>
          {!data?.sender?.marketing && <p className="text-xs text-amber-800">Sending requires Twilio approval for marketing.</p>}
        </div>}
        <h2 className="font-semibold">Recipients <span className="ml-2 rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-600">{unique.length} selected</span></h2>
        <p className="text-xs leading-5 text-muted">Search the waitlist, riders and drivers. Only contacts with permission for {promo ? "promotional texts" : "beta updates"} can be selected.</p>
        <div className="flex gap-2">
          <select disabled={!!offer} aria-label="Role" className={field} value={role} onChange={e => { setRole(e.target.value); setSelected([]); }}>
            <option value="">All roles</option><option value="rider">Riders</option><option value="driver">Drivers</option>
          </select>
          <select disabled={offer?.approvedOnly} aria-label="Application status" className={field} value={status} onChange={e => { setStatus(e.target.value); setSelected([]); }}>
            <option value="approved">Approved</option><option value="pending">Pending</option><option value="">All statuses</option><option value="rejected">Rejected</option><option value="inactive">Inactive</option>
          </select>
        </div>
        <RecipientPicker key={[role,status,offerId,promo,review].join(":")} people={audience} selected={selected} promo={promo} change={setSelected}/>
        <label className="block text-sm font-semibold">{promo ? "Additional message (optional)" : "Message"}
          <textarea id="sms-text" className={field + " mt-2 font-normal"} rows={4} maxLength={500} value={text} onChange={e => setText(e.target.value)} placeholder="Enter your beta update…" />
        </label>
      </fieldset>
      <section className="mc-panel space-y-4 !bg-gradient-to-br from-white via-white to-fuchsia-50">
        <h2 className="font-semibold">{review ? "Confirm your text" : "SMS preview"}</h2>
        <p className="whitespace-pre-wrap break-words ml-auto max-w-[88%] rounded-3xl rounded-br-md bg-slate-900 px-5 py-4 text-sm leading-6 text-white shadow-sm">{preview}</p>
        <p className="text-xs leading-5 text-muted">{preview.length} characters including sender and opt-out. Twilio charges per segment. Long messages and emoji can increase costs. Duplicate numbers receive one text.</p>
        {preview.length > 600 && <p role="alert">Shorten the message to 600 characters or fewer.</p>}
        {unique.length > smsLimit && <p className="text-xs text-muted">Keep this tab open for all {Math.ceil(unique.length / smsLimit)} batches of up to {smsLimit} texts.</p>}
        {review ? <>
          <ul className="max-h-44 overflow-auto text-sm">{recipients.map(p => <li key={p.id}>{p.name} · {p.role} · •••• {p.ending}</li>)}</ul>
          <button className={button} disabled={busy} onClick={send}>{busy ? "Sending…" : `Send to ${unique.length} now`}</button>
          <button className="ml-4 text-sm" disabled={busy} onClick={() => setReview("")}>Edit</button>
        </> : <button className={button} disabled={!canReview || busy} onClick={() => setReview(crypto.randomUUID())}>Review SMS ({unique.length})</button>}
      </section>
    </div>
    <SmsInvitations />
    <section className="mc-panel space-y-3">
      <h2 className="font-semibold">Recent SMS sends</h2>
      <p className="text-xs text-muted">Accepted means Twilio received the request. Check Twilio for final delivery. Check unknown results before resending.</p>
      {!data?.recent.length && <p className="text-sm text-muted">No SMS sends yet.</p>}
      {data?.recent.map(row => <article key={row.id} className="border-t border-line py-3 text-sm">
        <p className="text-xs text-muted">{new Date(row.at).toLocaleString()} · {row.size} numbers · {row.status} · {summary(row.counts)}</p>
        <p className="mt-2 break-words">{row.body}</p>
      </article>)}
    </section>
  </div>;
}
