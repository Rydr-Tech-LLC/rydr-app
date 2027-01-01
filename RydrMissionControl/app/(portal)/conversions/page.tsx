import {redirect} from "next/navigation";
import {getMissionControlSession} from "@/lib/session";
import {getWorkspaceDb} from "@/lib/firebaseAdmin";
import {currentWorkspace} from "@/lib/workspace";
import {visitSeries,totals,type Visit} from "@/lib/conversions";

export const dynamic="force-dynamic";
export default async function Page({searchParams}:{searchParams:Promise<{days?:string}>}){
  if(!await getMissionControlSession())redirect("/login");
  if(await currentWorkspace()!=="live-beta")redirect("/workspaces/live-beta/conversions");
  const requested=Number((await searchParams).days);
  const days=[1,7,30].includes(requested)?requested:7;
  const now=Date.now();
  const snap=await (await getWorkspaceDb()).collection("landingVisits").where("first",">=",new Date(now-days*86400000)).get();
  const rows=snap.docs.map(doc=>doc.data() as Visit);
  const t=totals(rows,now);
  const series=visitSeries(rows,now,days);
  const peak=Math.max(1,...series.map(p=>p.count));
  const sources={"instagram":"Instagram","facebook":"Facebook","meta":"Meta · unspecified","direct":"Direct / unknown","other":"Other referrals"};
  const steps=[["Website visits",t.visits],["Join clicks",t.clicks],["Forms started",t.starts],["Successful submissions",t.completed],["Visits with new applications",t.converted]] as const;
  return <div className="space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-4">
      <div><p className="mc-eyebrow">Rydr · Website</p><h1 className="text-3xl font-bold tracking-tight">Waitlist conversions</h1></div>
      <nav className="flex rounded-full border border-line bg-white p-1 text-sm font-semibold">
        {[1,7,30].map(n=><a key={n} href={"?days="+n} aria-current={n===days?"page":undefined} className={"rounded-full px-3 py-2 "+(n===days?"bg-indigo-700 text-white":"text-muted")}>{n===1?"24 hours":n+" days"}</a>)}
      </nav>
    </header>
    <section className="mc-panel space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h2 className="text-sm font-semibold">Website visits</h2><p className="text-4xl font-bold text-indigo-700">{t.visits.toLocaleString()}</p></div>
        <p className="text-sm text-muted">{t.pageViews.toLocaleString()} page views · {days===1?"Hourly":"Daily"} visits</p>
      </div>
      <div className="flex h-32 items-end gap-1 border-b border-line bg-slate-50 px-1">
        {series.map((p,i)=><div key={i} title={p.label+" ET · "+p.count+" visits"} className="flex-1 rounded-t bg-indigo-500" style={{height:(100*p.count/peak)+"%"}}/>)}
      </div>
      <div className="flex justify-between text-xs text-muted"><span>{series[0].label} ET</span><span>Now</span></div>
      <details className="text-xs"><summary className="cursor-pointer font-semibold text-indigo-700">View counts by interval</summary>
        {series.map((p,i)=><div key={i} className="flex justify-between border-b border-line py-2"><span>From {p.label} ET</span><b>{p.count}</b></div>)}
      </details>
    </section>
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {([["Conversion",t.rate,"bg-indigo-700 text-white"],["New applications",t.applications,"bg-teal-50 text-teal-900"],["Forms started",t.starts,"bg-sky-50 text-sky-900"],["Abandoned",t.abandoned,"bg-amber-50 text-amber-900"]] as const).map(([label,value,color])=>
        <section key={label} className={"rounded-2xl p-5 "+color}><h2 className="text-sm font-semibold">{label}</h2><p className="mt-2 text-3xl font-bold">{value}</p></section>)}
    </div>
    {!rows.length && <p className="mc-panel">No website visits recorded for this period.</p>}
    <div className="grid gap-4 lg:grid-cols-3">
      <section className="mc-panel space-y-4 lg:col-span-2"><h2 className="text-lg font-semibold">Signup activity</h2>
        {steps.map(([label,value])=><div key={label}><div className="mb-1 flex justify-between text-sm"><span>{label}</span><b>{value}</b></div>
          <div className="h-3 rounded-full bg-slate-100"><div className="h-full rounded-full bg-gradient-to-r from-indigo-700 to-violet-400" style={{width:(100*value/(t.visits||1))+"%"}}/></div></div>)}
      </section>
      <section className="mc-panel space-y-4"><h2 className="text-lg font-semibold">Rider or driver</h2>
        {(["rider","driver"] as const).map(role=><div key={role} className="rounded-xl bg-slate-50 p-4"><h3 className="font-semibold capitalize">{role}</h3>
          <p className="mt-2 text-sm">{t[role]} button clicks</p><p className="text-sm">{role==="rider"?t.riders:t.drivers} new applications</p></div>)}
      </section>
    </div>
    <section className="mc-panel overflow-auto"><h2 className="mb-3 text-lg font-semibold">Traffic sources</h2>
      <table className="hidden w-full text-right text-sm sm:table"><thead><tr><th className="text-left">Source</th><th>Visits</th><th>Starts</th><th>New applications</th><th>Conversion</th></tr></thead>
      <tbody>{Object.entries(sources).map(([id,label])=>{const x=totals(rows.filter(r=>r.channel===id),now);
        return <tr key={id} className="border-t border-line"><td className="py-3 text-left">{label}</td><td>{x.visits}</td><td>{x.starts}</td><td>{x.applications}</td><td>{x.rate}</td></tr>})}</tbody></table>
      <div className="sm:hidden">{Object.entries(sources).map(([id,label])=>{
        const x=totals(rows.filter(r=>r.channel===id),now);
        return <div key={id} className="border-t border-line py-3 text-sm">
          <div className="flex justify-between font-semibold"><span>{label}</span><span>{x.rate}</span></div>
          <p className="text-xs text-muted">{x.visits} visits · {x.starts} starts · {x.applications} new</p>
        </div>;
      })}</div>
    </section>
    <p className="text-xs leading-5 text-muted">A visit starts in a new tab or after 30 minutes of inactivity. Counts reflect visits that began in this period. Page views include reloads. Clicks count once per button per visit. Visitors can go straight to the form. An unsubmitted start is abandoned after 30 minutes. Conversion measures visits with at least one new application. Repeat submissions count as completed but don’t increase conversion.</p>
  </div>;
}
