"use client";
import { useEffect, useState } from "react";

async function submit(action:string, beta=false,promo=false) {
  const response = await fetch("/api/sms-preferences", { method:"POST",
    headers:{"Content-Type":"application/json"}, body:JSON.stringify({token:location.hash.slice(1),action,beta,promo}) });
  const data = await response.json();
  if (!response.ok) throw Error(data.error);
  return data;
}

export default function Preferences() {
  const [person,setPerson] = useState<{ending:string;bothRoles:boolean}>();
  const [message,setMessage] = useState("Checking your link…");
  const [beta,setBeta] = useState(false);
  const [promo,setPromo] = useState(false);
  const [busy,setBusy] = useState(false);
  const [saved,setSaved] = useState(false);
  useEffect(()=>{
    submit("check").then(data=>{setPerson(data);setMessage("");}).catch(e=>setMessage(e.message));
  },[]);
  async function save(){
    setBusy(true);
    try { await submit("save",beta,promo); setSaved(true); setMessage(""); }
    catch(e){setMessage(e instanceof Error?e.message:"Please try again.");}
    finally{setBusy(false);}
  }
  const card="flex cursor-pointer items-start gap-3 rounded-2xl border border-slate-200 p-4 has-[:checked]:border-rose-500 has-[:checked]:bg-rose-50";
  return <main className="min-h-screen bg-slate-100 px-4 py-12 text-slate-900">
    <section className="mx-auto max-w-lg space-y-5 rounded-3xl bg-white p-6 shadow-sm sm:p-9">
      <p className="font-bold tracking-wide text-rose-700">Rydr · Live Beta</p>
      <h1 className="text-2xl font-bold">{saved?"Your choices are saved":"Choose your text updates"}</h1>
      {message && <p role="status">{message}</p>}
      {person && (saved ? <p>You opted in to {[beta && "beta updates",promo && "offers and rewards"].filter(Boolean).join(" and ")} for the number ending in {person.ending}. Your beta approval is unchanged.</p> : <>
        <p>Choose either or both for the number ending in <strong>{person.ending}</strong>. {person.bothRoles && "Your choices apply to both rider and driver applications."}</p>
        <fieldset disabled={busy} className="space-y-3">
          <label className={card}><input className="mt-1" type="checkbox" checked={beta} onChange={e=>setBeta(e.target.checked)}/><span><strong>Beta updates</strong><br/>I agree to receive automated Rydr texts about beta approval, launch announcements and reminders.</span></label>
          <label className={card}><input className="mt-1" type="checkbox" checked={promo} onChange={e=>setPromo(e.target.checked)}/><span><strong>Offers and rewards</strong><br/>I agree to receive recurring automated marketing texts from Rydr about discounts, driver incentives, RydrBank rewards and promotions.</span></label>
        </fieldset>
        <p className="text-sm leading-6">Both choices are optional. Consent is not required to join or purchase. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. <a className="underline" href="https://www.rydr-go.com/terms/">Terms</a> · <a className="underline" href="https://www.rydr-go.com/privacy/">Privacy</a></p>
        <button className="w-full rounded-full bg-rose-600 p-3 font-semibold text-white disabled:opacity-40" disabled={busy||(!promo&&!beta)} onClick={save}>{busy?"Saving…":"Save my choices"}</button>
        <p className="text-sm text-slate-600">Prefer no texts? Close this page without saving. If the number looks wrong, contact support@rydr-go.com.</p>
      </>)}
    </section>
  </main>;
}
