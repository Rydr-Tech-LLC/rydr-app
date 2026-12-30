"use client";

import { useCallback, useEffect, useState } from "react";
import { useWorkspace } from "@/components/WorkspaceContext";
import { smsBody, smsLimit } from "@/lib/sms";

type Person = { id: string; revision: string; name: string; role: string; ending: string; status: string };
type Counts = Record<string, number>;
type History = { id: string; at: string; body: string; status: string; size: number; counts: Counts };
type Data = { recipients: Person[]; recent: History[]; sender: { ready: boolean; message: string } };
const endpoint = "/api/notifications/sms";
const summary = (counts: Counts) => Object.entries(counts).map(([key, count]) => count + " " + key).join(" · ");
const field = "w-full rounded-xl border border-line bg-white p-3 text-sm";
const button = "rounded-xl bg-ink px-5 py-3 text-sm font-semibold text-white disabled:opacity-50";

export default function SmsComposer() {
  const workspace = useWorkspace();
  const [data, setData] = useState<Data>();
  const [role, setRole] = useState("");
  const [status, setStatus] = useState("approved");
  const [query, setQuery] = useState("");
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
  const visible = (data?.recipients ?? []).filter(p => (!role || role === p.role) && (!status || status === p.status)
    && (p.name + " " + p.ending).toLowerCase().includes(query.trim().toLowerCase()));
  const recipients = visible.filter(p => selected.includes(p.id));
  async function send() {
    if (!review || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", "x-rydr-workspace": workspace },
        body: JSON.stringify({ text, id: review, people: recipients.map(({ id, revision }) => ({ id, revision })) }),
      });
      const result = await response.json();
      if (!response.ok) { setError(result.error); return; }
      setNotice(summary(result.counts));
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
      <fieldset disabled={!!review || busy} className="mc-panel min-w-0 space-y-4">
        <h2 className="font-semibold">Choose recipients · {selected.length} selected</h2>
        <p className="text-xs leading-5 text-muted">Only waitlist members who opted into beta texts with a US number appear here. Select up to {smsLimit} per send. Changing filters clears your selection.</p>
        <div className="flex gap-2">
          <select aria-label="Role" className={field} value={role} onChange={e => { setRole(e.target.value); setSelected([]); }}>
            <option value="">Both roles</option><option value="rider">Riders</option><option value="driver">Drivers</option>
          </select>
          <select aria-label="Application status" className={field} value={status} onChange={e => { setStatus(e.target.value); setSelected([]); }}>
            <option value="approved">Approved</option><option value="pending">Pending</option><option value="">Both statuses</option>
          </select>
        </div>
        <input className={field} aria-label="Search recipients" placeholder="Name or last four digits" value={query} onChange={e => { setQuery(e.target.value); setSelected([]); }} />
        <div className="flex justify-between text-xs text-fuchsia-800">
          <button disabled={visible.length > smsLimit} onClick={() => setSelected(visible.map(p => p.id))}>Select all ({visible.length})</button>
          <button onClick={() => setSelected([])}>Clear selection</button>
        </div>
        <div className="max-h-72 overflow-auto">
          {visible.length === 0 && <p className="py-5 text-sm text-muted">{data ? "No opted-in contacts match these filters." : "Loading…"}</p>}
          {visible.map(p => <label key={p.id} className="flex items-center gap-3 border-t border-line py-3 text-sm">
            <input type="checkbox" checked={selected.includes(p.id)} disabled={selected.length >= smsLimit && !selected.includes(p.id)}
              onChange={e => setSelected(e.target.checked ? [...selected, p.id] : selected.filter(id => id !== p.id))} />
            <span>{p.name} · •••• {p.ending}<span className="block text-xs capitalize text-muted">{p.role} · {p.status}</span></span>
          </label>)}
        </div>
        <label className="block text-sm font-semibold">Message
          <textarea id="sms-text" className={field + " mt-2 font-normal"} rows={4} maxLength={500} value={text} onChange={e => setText(e.target.value)} placeholder="Enter your beta update…" />
        </label>
      </fieldset>
      <section className="mc-panel space-y-4">
        <h2 className="font-semibold">{review ? "Confirm your text" : "SMS preview"}</h2>
        <p className="whitespace-pre-wrap break-words rounded-2xl rounded-bl-sm bg-fuchsia-50 p-4 text-sm leading-6">{smsBody(text || "Your message…")}</p>
        <p className="text-xs leading-5 text-muted">{smsBody(text).length} characters including sender and opt-out. Twilio charges per segment. Long messages and emoji can increase costs. Duplicate numbers receive one text.</p>
        {review ? <>
          <ul className="max-h-44 overflow-auto text-sm">{recipients.map(p => <li key={p.id}>{p.name} · {p.role} · •••• {p.ending}</li>)}</ul>
          <button className={button} disabled={busy} onClick={send}>{busy ? "Sending…" : "Send SMS now"}</button>
          <button className="ml-4 text-sm" disabled={busy} onClick={() => setReview("")}>Edit</button>
        </> : <button className={button} disabled={!data?.sender?.ready || busy || !recipients.length || !text.trim()} onClick={() => setReview(crypto.randomUUID())}>Review SMS ({recipients.length})</button>}
      </section>
    </div>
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
