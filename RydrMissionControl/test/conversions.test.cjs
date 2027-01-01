const {test}=require("node:test");
const assert=require("node:assert/strict");
const ts=require("typescript");
const fs=require("node:fs");
const path=require("node:path");
function load(file,mocks={}){
  const js=ts.transpileModule(fs.readFileSync(path.join(__dirname,"..",file),"utf8"),
    {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const m={exports:{}};
  new Function("require","module","exports",js)(name=>mocks[name]??require(name),m,m.exports);
  return m.exports;
}
test("website events and real waitlist handler share the visit, excluding duplicate applications",async()=>{
  const visits=new Map();
  let existing=false;
  const db={
    collection:name=>name==="landingVisits"?{doc:id=>id}:{
      where(){return this},limit(){return this},
      get:async()=>({empty:!existing,docs:[{id:"old",ref:"old"}]}),
      add:async()=>({id:"new"}),doc:()=>({set:async()=>{}})
    },
    runTransaction:async fn=>fn({
      get:async id=>({exists:visits.has(id),get:()=> "approved"}),
      set:(id,fields)=>visits.set(id,{...visits.get(id),...fields})
    })
  };
  const mock={ok:true};
  const conversions=load("lib/conversions.ts");
  const mocks={
    "firebase-admin/firestore":{FieldValue:{serverTimestamp:()=>({toMillis:()=>Date.now()}),increment:n=>n,delete:()=>null}},
    "@/lib/firebaseAdmin":{getWorkspaceDb:async()=>db},
    "@/lib/workspace":{currentWorkspace:async()=>"live-beta"},
    "@/lib/sms":load("lib/sms.ts"),"@/lib/conversions":conversions,
    "@/src/services/notifications/NotificationService":{notificationService:{
      sendWaitlistConfirmation:async()=>mock,sendWaitlistInternalAlert:async()=>mock}}
  };
  mocks["@/lib/recordVisit"]=load("lib/recordVisit.ts",mocks);
  const events=load("app/api/waitlist/events/route.ts",mocks);
  const waitlist=load("app/api/waitlist/route.ts",mocks);
  const request=(body,origin="https://www.rydr-go.com")=>new Request("https://example.com",{
    method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)});
  const body={channel:"instagram",visitId:crypto.randomUUID()};
  assert.equal((await events.POST(request({...body,event:"view"},"https://example.org"))).status,403);
  assert.equal((await events.POST(request({...body,event:"newDriver"}))).status,400);
  for(const event of ["view","driver","start"])
    assert.equal((await events.POST(request({...body,event}))).status,204);
  const submit=()=>waitlist.POST(request({...body,source:"rydr-go.com/driver",role:"driver",email:"visitor@example.com",
    firstName:"Sample",lastName:"Visitor",phoneNumber:"4045550100"}));
  assert.equal((await submit()).status,201);
  assert.equal(visits.size,1);
  existing=true;
  body.visitId=crypto.randomUUID();
  assert.equal((await submit()).status,200);
  const totals=conversions.totals([...visits.values()],Date.now());
  assert.equal(totals.driver,1);
  assert.equal(totals.drivers,1);
  assert.equal(totals.completed,2);
  assert.equal(totals.rate,"50.0%");
  assert(!JSON.stringify([...visits.values()]).includes("visitor@example.com"));
});
