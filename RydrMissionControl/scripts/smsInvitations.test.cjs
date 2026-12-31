const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
function load(relative, mocks) {
  const filename = path.join(__dirname, '..', relative);
  const js = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(name => name in mocks ? mocks[name] : require(name), module, module.exports);
  return module.exports;
}
const sms = load('lib/sms.ts', {});
const invites=load('lib/smsInvitations.ts',{'./sms':sms});
const template=load('src/services/notifications/templates/smsInvite.ts',{'./genericTemplate':load('src/services/notifications/templates/genericTemplate.ts',{})});
const member={firstName:"Alex",email:"alex@example.com",phoneNumber:"4045550100",role:"rider",status:"approved"};
const rows=[{id:"r",data:member},{id:"d",data:{...member,email:"ALEX@example.com",role:"driver"}}];
test("one email per address and no conflicting number, rejected, opted-out or enrolled contacts",()=>{
  assert.deepEqual(invites.groupInvites(rows)[0].ids,['d','r']);
  for(const change of [{phoneNumber:"4045550101"},{smsOptOut:true},{status:"rejected"},{smsConsent:{}}])
    assert.equal(invites.groupInvites([rows[0],{id:"d",data:{...member,...change}}]).length,0);
});
test("preview is personalized and uses an inert link",()=>{
  const sample=template.smsInvite("Alex","#preview");
  assert.match(sample.html,/Hi Alex,/);
  assert.match(sample.html,/href="#preview"/);
  assert.match(sample.html,/Offers and rewards<\/strong> — Ride discounts/);
  assert.match(sample.html,/Beta updates<\/strong> — Launch/);
});
test("checking is read-only, saving is explicit for both roles, and replay, invalid links and stale approvals fail",async()=>{
  const token="a".repeat(64);
  const link={ids:["r","d"],identity:invites.hash("alex@example.com|+14045550100"),expiresAt:{toMillis:()=>Date.now()+50000}};
  const updates=[];
  const db={collection:name=>({doc:id=>({id,name})}),runTransaction:fn=>fn({
    get:async ref=>({data:()=>ref.id===invites.hash(token)?link:null}),
    getAll:async()=>rows.map(row=>({id:row.id,data:()=>row.data})),
    update:(ref,change)=>{if(ref.name==='smsPreferenceLinks')Object.assign(link,change);else updates.push(change);}
  })};
  const api=load("app/api/sms-preferences/route.ts",{
    "@/lib/firebaseAdmin":{getWorkspaceDb:async()=>db},"@/lib/workspace":{currentWorkspace:async()=>"live-beta"},
    "@/lib/sms":sms,"@/lib/smsInvitations":invites});
  const post=(data={})=>api.POST(new Request("https://example.com",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token,action:"save",beta:true,promo:false,...data})}));
  assert.equal((await post({action:"check"})).status,200);
  assert.equal((await post({token:"b".repeat(64)})).status,400);
  assert.equal((await post({beta:false})).status,400);
  rows[1].data.status="rejected";
  assert.equal((await post()).status,400);
  rows[1].data.status="approved";
  assert.equal(updates.length,0);
  assert.equal((await post()).status,200);
  assert.equal((await post()).status,400);
  assert.equal(updates.length,2);
  assert.ok(updates.every(u=>u.smsConsent && !u.promoSmsConsent && !u.status));
  delete link.usedAt;
  link.expiresAt={toMillis:()=>1};
  assert.equal((await post()).status,400);
});
