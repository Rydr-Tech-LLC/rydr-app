const channels = ["instagram","facebook","meta","direct","other"];
export function visitKey(id:unknown, channel:unknown) {
  if (typeof id!=="string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) return null;
  return {id,channel:typeof channel==="string" && channels.includes(channel)?channel:"other"};
}

type Stamp={toMillis():number};
export type Visit={channel:string;first:Stamp;pageViews?:number;view?:Stamp;start?:Stamp;join?:Stamp;rider?:Stamp;driver?:Stamp;
  submitted?:Stamp;newRider?:Stamp;newDriver?:Stamp;last:Stamp};

export function totals(rows:Visit[],now:number) {
  const visits=rows.length;
  const count=(test:(v:Visit)=>unknown)=>rows.filter(test).length;
  const converted=count(v=>v.newRider||v.newDriver);
  const riders=count(v=>v.newRider),drivers=count(v=>v.newDriver);
  return {visits,pageViews:rows.reduce((sum,row)=>sum+(row.pageViews??0),0), clicks:count(v=>v.rider||v.driver||v.join),rider:count(v=>v.rider),driver:count(v=>v.driver),
    starts:count(v=>v.start||v.submitted),completed:count(v=>v.submitted),
    abandoned:count(v=>v.start&&!v.submitted&&now-v.last.toMillis()>=1800000),
    converted,riders,drivers,applications:riders+drivers,
    rate:visits?(100*converted/visits).toFixed(1)+"%":"—"};
}

export function visitSeries(rows:Visit[],now:number,days:number){
  const hourly=days===1;
  const bucket=hourly?3600000:86400000;
  const start=now-days*86400000;
  const formatter=new Intl.DateTimeFormat("en-US",hourly?
    {timeZone:"America/New_York",hour:"numeric",minute:"2-digit"}:
    {timeZone:"America/New_York",month:"short",day:"numeric"});
  const points=Array.from({length:hourly?24:days},(_,i)=>({
    label:formatter.format(start+i*bucket),count:0
  }));
  for(const row of rows){
    const i=Math.floor((row.first.toMillis()-start)/bucket);
    if(i>=0 && i<points.length)points[i].count++;
  }
  return points;
}
