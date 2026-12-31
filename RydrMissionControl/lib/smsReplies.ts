import "server-only";
import { smsConfig } from "./twilioSms";

export interface SmsReply {
  id:string;
  phone:string;
  at:number;
  body:string;
  incoming:boolean;
  status:string;
  media:number;
}

type ProviderMessage = {
  account_sid:string; sid:string; from:string; to:string; direction:string;
  date_sent:string; date_created:string; status:string; body:string; num_media:string;
};

export async function readMessages(config:NonNullable<ReturnType<typeof smsConfig>>, peer?:string, page?:string) {
  const sender=config.sender.From;
  if (!sender) throw Error("Missing sender");
  const query=new URLSearchParams(peer ? {From:sender,To:peer} : {To:sender});
  query.set("PageSize","100");
  if (page) query.set("PageToken",page);
  const url=`https://api.twilio.com/2010-04-01/Accounts/${config.sid}/Messages.json?${query}`;
  const response=await fetch(url,{
    headers:{Authorization:"Basic "+Buffer.from(config.sid+":"+config.token).toString("base64")},
    redirect:"error",cache:"no-store",signal:AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error("Unable to read messages");
  const data=await response.json();
  const messages:SmsReply[]=data.messages.flatMap((m:ProviderMessage)=>{
    if (m.account_sid!==config.sid) return [];
    if (peer ? m.from!==sender || m.to!==peer || !m.direction.startsWith("outbound")
      : m.to!==sender || m.direction!=="inbound") return [];
    return [{id:m.sid,phone:peer||m.from,incoming:!peer,body:m.body||"",media:Number(m.num_media)||0,
      at:Date.parse(m.date_sent||m.date_created),status:m.status}];
  });
  // Only use the pagination token. Never forward credentials to an arbitrary URL.
  const next=data.next_page_uri ? new URL(data.next_page_uri,url).searchParams.get("PageToken") : null;
  return {messages,next};
}
