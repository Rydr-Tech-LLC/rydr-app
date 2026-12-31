import { BatteryFull, Check, Signal, Smartphone, Wifi } from "lucide-react";

export default function SmsPreview({body, promo, selected, ready, eligible, review}: {
  body:string;promo:boolean;selected:number;ready:boolean;eligible:number;review:boolean;
}) {
  return <div className="sms-stage" data-kind={promo?"promo":"beta"}>
    <div className="flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 font-semibold"><Smartphone size={17}/>{review?"Final review":"Live preview"}</h2>
      <span className="rounded-full bg-white/20 px-3 py-1 text-xs font-medium">{promo?"Offer":"Beta update"}</span>
    </div>
    <div className="sms-phone">
      <div aria-hidden="true" className="flex items-center justify-between px-4 pt-2 text-[11px] font-bold">
        <span>9:41</span><div className="flex gap-1"><Signal size={13}/><Wifi size={13}/><BatteryFull size={15}/></div>
      </div>
      <div className="flex flex-col items-center gap-1 border-b border-slate-100 pb-3 pt-1">
        <span className="sms-avatar">R</span>
        <div className="text-xs font-bold">Rydr</div>
      </div>
      <div className="px-3 pb-4 pt-3">
        <div className="mb-3 text-center text-[10px] font-medium text-slate-500">Text message · SMS</div>
        <div className="sms-bubble" aria-label="Message preview">{body || <span className="text-slate-500">Your message will appear here as you type.</span>}</div>
      </div>
      <div className="mx-auto mb-2 mt-auto h-1 w-24 rounded-full bg-slate-900"/>
    </div>
    <div className="flex flex-wrap justify-center gap-2 text-xs font-medium">
      <span className="rounded-full bg-black/20 px-3 py-1.5">{body.length} characters</span>
      <span className="rounded-full bg-black/20 px-3 py-1.5">{selected} selected</span>
    </div>
    <div className="mt-3 flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs">
      <span className="inline-flex items-center gap-1"><Check size={14}/>Auto opt-out text</span>
      <span>{!ready?"Sending paused":eligible?"Sender ready":"No eligible contacts"}</span>
    </div>
  </div>;
}
