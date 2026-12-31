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
const twilio = load('lib/twilioSms.ts', { 'server-only': {}, './sms': sms });
const phone = '+14045550100';
const entry = { role: 'rider', status: 'approved', phoneNumber: '(404) 555-0100',
  smsConsent: { version: sms.consentVersion, phone, at: new Date() } };
test('only explicit current consent tied to the same number qualifies', () => {
  assert.equal(sms.eligiblePhone(entry), phone);
  for (const change of [{ smsConsent: null }, { smsOptOut: true }, { status: 'rejected' },
      { phoneNumber: '+14045550101' }, { role: 'staff' }, { phoneNumber: 'abc' }])
    assert.equal(sms.eligiblePhone({ ...entry, ...change }), null);
});
test('Twilio sends branded form data, reports STOP and never retries uncertain results', async t => {
  const config = { sid: 'AC' + 'a'.repeat(32), token: 'dummy', sender: { From: '+12025550100' } };
  const body = sms.smsBody('Welcome!');
  assert.equal(body, 'Rydr: Welcome! Reply STOP to opt out.');
  const mock = t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(init.body.get('To'), phone);
    assert.equal(init.body.get('From'), config.sender.From);
    assert.equal(init.body.get('Body'), body);
    return Response.json({sid: 'SMtest', status: 'queued'}, {status:201});
  });
  assert.equal((await twilio.sendText(config, phone, body)).status, 'accepted');
  mock.mock.mockImplementation(async () => Response.json({code:21610},{status:400}));
  assert.equal((await twilio.sendText(config, phone, body)).status, 'blocked');
  mock.mock.mockImplementation(async () => {throw Error()});
  assert.equal((await twilio.sendText(config, phone, body)).status, 'unknown');
  assert.equal(mock.mock.callCount(),3);
});
test('SMS route enforces live staff access, refreshes consent, deduplicates phones and suppresses replay', async () => {
  let admin = false, workspace = 'test', calls = 0;
  let marketing = false, blocked = false;
  const offer = { title:"RydrBank", status:"active", audience:"drivers", startsAt:{toMillis:()=>1}, endsAt:{toMillis:()=>Date.now()+10000} };
  const seen = new Set();
  const reference = id => ({id,update:async()=>{},collection:()=>({doc:()=>({create:async()=>{}})})});
  const db = {collection:()=>({doc:reference}),runTransaction:fn=>fn({
    get:async ref=>({exists:seen.has(ref.id),data:()=>offer,updateTime:{toMillis:()=>321}}),
    create:ref=>seen.add(ref.id),
    getAll:async (...refs)=>refs.map(({id})=>({id,exists:blocked && id===require("crypto").createHash("sha256").update(phone).digest("hex"),data:()=>entry,updateTime:{toMillis:()=>123}}))
  })};
  const route = load('app/api/notifications/sms/route.ts', {
    '@/lib/session':{getMissionControlSession:async()=>admin && {uid:'staff'}},
    '@/lib/workspace':{currentWorkspace:async()=>workspace},
    '@/lib/firebaseAdmin':{getWorkspaceDb:async()=>db},
    '@/lib/sms':sms, '@/lib/twilioSms':{smsConfig:()=>({}),senderReadiness:async()=>({ready:true,marketing}),sendText:async()=>{calls++;return {status:'accepted'}}}
  });
  const people = ['a','b'].map(id=>({id,revision:require('crypto').createHash('sha256').update(id+'123').digest('hex')}));
  const input = {text:'hello',id:crypto.randomUUID(),people};
  const send = () => route.POST(new Request('https://example.com',{method:'POST',headers:{'content-type':'application/json','x-rydr-workspace':'live-beta'},body:JSON.stringify(input)}));
  assert.equal((await send()).status,403);
  admin=true;
  assert.equal((await send()).status,403);
  workspace='live-beta';
  entry.smsOptOut=true;
  assert.equal((await send()).status,409);
  entry.smsOptOut=false;
  blocked=true;
  assert.equal((await send()).status,409);
  blocked=false;
  assert.equal((await send()).status,200);
  assert.equal((await send()).status,409);
  assert.equal(calls,1);
  Object.assign(input,{id:crypto.randomUUID(),promotionId:"test",promotionRevision:321,text:""});
  assert.equal((await send()).status,409);
  marketing=true;
  assert.equal((await send()).status,409);
  entry.promoSmsConsent={...entry.smsConsent,version:sms.promoConsentVersion};
  assert.equal((await send()).status,409);
  offer.audience="riders";
  assert.equal((await send()).status,200);
  assert.equal(calls,2);
  delete entry.promoSmsConsent;
});
test('only the registered SMS sender with current approval can send', async t => {
  const config = { sid: 'ACtest', token: 'dummy', sender: { From: phone } };
  const row = { account_sid: config.sid, tollfree_phone_number_sid: 'PNtest', status: 'PENDING_REVIEW' };
  t.mock.method(global, 'fetch', async url => url.includes('IncomingPhoneNumbers')
    ? Response.json({incoming_phone_numbers:[{phone_number:phone,sid:'PNtest',capabilities:{sms:true}}]})
    : Response.json({meta:{key:'verifications'},verifications:[row]}));
  for (const status of ['PENDING_REVIEW','IN_REVIEW','TWILIO_REJECTED','TWILIO_APPROVED']) {
    row.status=status;
    assert.equal((await twilio.senderReadiness(config)).ready,status==='TWILIO_APPROVED');
  }
  row.tollfree_phone_number_sid='PNother';
  assert.equal((await twilio.senderReadiness(config)).ready,false);
});

test("contact search supports names, formatted phones, partial digits and country code", () => {
  for (const q of ['SMITH',' alex   smith ', '40455','+1 (404) 555-0100','404-555-0100','0100'])
    assert.equal(sms.matchesContact('Alex Smith', phone, q),true);
  for (const q of ['(-)', '9999','Other']) assert.equal(sms.matchesContact('Alex Smith',phone,q),false);
});
test('promo consent is separate and tied to the number', () => {
  assert.equal(sms.eligiblePhone(entry,true),null);
  const promo = {...entry,smsConsent:null,promoSmsConsent:{...entry.smsConsent,version:sms.promoConsentVersion}};
  assert.equal(sms.eligiblePhone(promo,true),phone);
  assert.equal(sms.eligiblePhone(promo),null);
  assert.equal(sms.eligiblePhone({...promo,smsOptOut:true},true),null);
});
test('promotions must be current, shareable and match the registered audience', () => {
  const p = {title:'First ride',status:'active',audience:'riders',applicationMode:'code',promoCode:'GO',
    startsAt:{toMillis:()=>1},endsAt:{toMillis:()=>1000},audienceRule:'beta'};
  const offer=sms.smsPromotion(p,100);
  assert.equal(offer.role,'rider');
  assert.equal(offer.approvedOnly,true);
  assert.match(offer.copy,/Use code GO\./);
  for(const change of [{status:'paused'},{promoCode:''},{audienceRule:'specific'},{audienceRule:'new'}])
    assert.equal(sms.smsPromotion({...p,...change},100),null);
  assert.equal(sms.smsPromotion(p,1000),null);
});

test('predictive results match first or last word prefixes and exclude interior letters',()=>{
  for(const name of ['Nora Smith','Alex Nguyen','Nina Nunnally'])assert.ok(sms.matchesContact(name,phone,'n'));
  assert.equal(sms.matchesContact('Janet Jones',phone,'n'),false);
  assert.ok(sms.matchesContact('Jean Nelson',phone,'jean ne'));
});
test('account directory uses profile status, contact aliases and explicit consent',()=>{
  const driver=sms.directoryPerson('drivers',{legalFirstName:'Nora',legalLastName:'Diaz',phoneE164:phone,driverApprovalStatus:'approved'});
  assert.equal(sms.directoryName(driver),'Nora Diaz');
  assert.equal(driver.role,'driver');
  assert.equal(driver.status,'approved');
  assert.equal(sms.eligiblePhone(driver),null);
  const rider=sms.directoryPerson('riders',{...entry,accountStatus:'active'});
  assert.equal(sms.eligiblePhone(rider),phone);
  assert.equal(sms.eligiblePhone(sms.directoryPerson('riders',{...entry,accountStatus:'suspended'})),null);
});

test("inbox only reads replies for the configured number and matching sent context",async t=>{
  const inbox=load("lib/smsReplies.ts",{"server-only":{},"./twilioSms":twilio});
  const sender="+12025550100",config={sid:"ACtest",token:"dummy",sender:{From:sender}};
  const msg={sid:"SM1",account_sid:"ACtest",from:phone,to:sender,direction:"inbound",body:"Hello",date_sent:"2026-12-30T12:00:00Z"};
  const sent={...msg,sid:"SM2",direction:"outbound-api",to:phone,from:sender};
  const mock=t.mock.method(global,"fetch",async(url,opts)=>{
    assert.equal(new URL(url).hostname,"api.twilio.com");
    assert.equal(opts.method??"GET","GET");
    return Response.json({messages:[msg,sent,{...msg,to:"+12025550000"},{...msg,account_sid:"ACother"}],next_page_uri:"/Messages.json?PageToken=abc"});
  });
  const first=await inbox.readMessages(config);
  assert.equal(first.next,"abc");
  assert.deepEqual(first.messages.map(m=>m.id),["SM1"]);
  assert.equal(new URL(mock.mock.calls[0].arguments[0]).searchParams.get("To"),sender);
  assert.deepEqual((await inbox.readMessages(config,phone)).messages.map(m=>m.id),["SM2"]);
  mock.mock.mockImplementation(async()=>Response.json({},{status:403}));
  await assert.rejects(inbox.readMessages(config));
});
test("inbox requires authorized staff in Live Beta",async()=>{
  let admin=false,workspace="live-beta";
  const api=load("app/api/notifications/sms/replies/route.ts",{
    "@/lib/session":{getMissionControlSession:async()=>admin},
    "@/lib/workspace":{currentWorkspace:async()=>workspace},
    "@/lib/twilioSms":{smsConfig:()=>({sender:{From:phone}})},
    "@/lib/firebaseAdmin":{getWorkspaceDb:async()=>({collection:()=>({select:()=>({get:async()=>({docs:[]})})})})},
    "@/lib/smsReplies":{readMessages:async()=>({messages:[]})}});
  const read=()=>api.POST(new Request("https://example.com",{method:"POST",headers:{"x-rydr-workspace":"live-beta"},body:"{}"}));
  assert.equal((await read()).status,403);
  admin=true;workspace="test";assert.equal((await read()).status,403);
  workspace="live-beta";assert.equal((await read()).status,200);
});

test('email acceptance alone leaves SMS consent pending', () => {
  const row = sms.consentRecord({...entry,smsConsent:null},{status:'accepted',createdAt:{toMillis:()=>123}});
  assert.equal(row.invitation,'Sent');
  assert.equal(row.invitedAt,123);
  assert.equal(row.status,'Awaiting consent');
  assert.deepEqual(row.choices,[]);
});
test('consent details show valid channels only and honor opt-outs', () => {
  const both = {...entry,role:'driver',promoSmsConsent:{version:sms.promoConsentVersion,phone,at:{toMillis:()=>456},source:'live-beta-email-preferences'}};
  const row = sms.consentRecord(both);
  assert.equal(row.status,'Opted in');
  assert.deepEqual(row.choices.map(c=>c.label),['Beta updates','Promotions']);
  assert.equal(row.choices[1].at,456);
  assert.equal(row.choices[1].source,'live-beta-email-preferences');
  assert.equal(sms.consentRecord({...both,phoneNumber:'+14045550101'}).status,'Awaiting consent');
  const stopped = sms.consentRecord({...both,smsOptOut:true});
  assert.equal(stopped.status,'Opted out');
  assert.deepEqual(stopped.choices,[]);
});

test('manual preferences require confirmation and current records, audit both actions and protect opt-outs',async()=>{
  const member={status:'approved',role:'driver',phoneNumber:phone,email:'alex@example.com'};
  const rider={...member,role:'rider',email:' ALEX@example.com ',phoneNumber:'404-555-0100'};
  const docs=[member,rider].map((m,i)=>({id:i?'rider':'member',ref:m,data:()=>m,updateTime:{toMillis:()=>42}}));
  const revision=sms.consentGroups(docs)[0].revision;
  const logs=[];
  let blocked=false;
  const db={collection:name=>({where:()=>({name}),doc:id=>({name,id:id||'audit'})}),runTransaction:fn=>fn({
    get:async ref=>ref.name==='betaWaitlist'?{docs}:{exists:blocked},
    update:(ref,data)=>Object.assign(ref,data),
    create:(ref,data)=>{if(ref.name==='audits') logs.push(data);else if(ref.name==='smsSuppression')blocked=true;}
  })};
  const route=load('app/api/notifications/sms/consent/route.ts',{
    '@/lib/session':{getMissionControlSession:async()=>({uid:'staff'})},
    '@/lib/workspace':{currentWorkspace:async()=>'live-beta'},
    '@/lib/firebaseAdmin':{getWorkspaceDb:async()=>db},
    '@/lib/smsInvitations':{hash:x=>x},'@/lib/sms':sms
  });
  const post=async overrides=>(await route.POST(new Request('https://example.com',{method:'POST',
    headers:{'content-type':'application/json','x-rydr-workspace':'live-beta'},
    body:JSON.stringify({action:'verbal',id:'member',revision,phone,channel:'phone',confirmed:true,at:Date.now()-5000,...overrides})
  }))).status;
  assert.equal(await post({confirmed:false}),400);
  assert.equal(await post({channel:'email'}),400);
  assert.equal(await post({revision:41}),409);
  assert.equal(await post({phone:'+14045550101'}),409);
  assert.equal(await post({}),200);
  assert.equal(sms.eligiblePhone(member),phone);
  assert.equal(sms.eligiblePhone(member,true),null);
  assert.equal(sms.eligiblePhone(rider),phone);
  assert.equal(sms.groupedConsent([rider,member]).choices.length,1);
  assert.deepEqual(logs[0].targetIds,['member','rider']);
  assert.equal(logs[0].adminUid,'staff');
  assert.equal(logs[0].script,sms.verbalScript);
  assert.equal(await post({action:'stop',channel:'text'}),200);
  assert.equal(blocked,true);
  assert.equal(rider.smsOptOut,true);
  assert.equal(sms.eligiblePhone(member),null);
  assert.equal(await post({}),409);
  assert.equal(logs.length,2);
});

test('consent groups match both contact fields and exclude inactive applications',()=>{
  const doc=(id,extra={})=>({id,updateTime:{toMillis:()=>50},data:()=>({...entry,email:'a@example.com',...extra})});
  const groups=sms.consentGroups([doc('a'),doc('b',{role:'driver',email:'A@example.com',phoneNumber:phone}),
    doc('c',{email:'other@example.com'}),doc('d',{phoneNumber:'+14045550101'}),doc('e',{status:'pending'})]);
  assert.equal(groups.length,3);
  assert.equal(groups[0].role,'rider & driver');
  assert.equal(groups[0].group.length,2);
  assert.equal(sms.groupedConsent([entry,{...entry,smsOptOut:true}]).status,'Opted out');
  assert.equal(sms.groupedConsent([entry,{...entry,smsConsent:null}]).betaComplete,false);
});

test('resend rebuilds the exact message and refuses changed promotions',()=>{
  const copy='Ride bonus. Ends tomorrow.';
  const text='Line one\nLine two';
  assert.equal(sms.smsDraftText(sms.smsBody(text)),text);
  assert.equal(sms.smsDraftText(sms.smsBody(copy),{copy}),'');
  assert.equal(sms.smsDraftText(sms.smsBody(copy+' '+text),{copy}),text);
  assert.equal(sms.smsDraftText(sms.smsBody(copy),{copy:'Changed'}),null);
  assert.equal(sms.smsDraftText('unrecognized'),null);
});
test('resend deduplicates and respects failures, current consent, role and approval',()=>{
  const results=new Map(['accepted','failed','blocked','unknown','failed','accepted'].map((s,i)=>[String(i),s]));
  const contacts=Array.from({length:7},(_,i)=>({id:String(i),phone:String(i),role:i===1?'driver':'rider',
    status:i===5?'pending':'approved',beta:i!==4,promo:i!==4}));
  contacts.push({...contacts[0],id:'dual'});
  assert.deepEqual(sms.resendSelection(contacts,results,false),['dual','1','5']);
  assert.deepEqual(sms.resendSelection(contacts,results,true),['1']);
  assert.deepEqual(sms.resendSelection(contacts,results,false,{role:'rider',approvedOnly:true}),['dual']);
});

test('marketing staff can reopen a completed send without writing or sending',async()=>{
  const digest=value=>require('node:crypto').createHash('sha256').update(value).digest('hex');
  const results=[{id:digest(phone),data:()=>({status:'failed'})}];
  const sent={id:'previous',data:()=>({status:'completed',createdAt:{toDate:()=>new Date()},body:sms.smsBody('Hello'),size:1,counts:{failed:1}}),
    ref:{collection:()=>({select:()=>({get:async()=>({docs:results})})})}};
  const contact={id:'contact',ref:{parent:{id:'betaWaitlist'}},updateTime:{toMillis:()=>1},
    data:()=>({...entry,smsOptOut:false})};
  const blocks=[];
  const tables={smsAnnouncements:[sent],betaWaitlist:[contact],smsSuppression:blocks};
  const db={collection:name=>({orderBy(){return this},limit(){return this},select(){return this},where(){return this},
    get:async()=>({docs:tables[name]||[]})})};
  const route=load('app/api/notifications/sms/route.ts',{
    '@/lib/session':{getMissionControlSession:async()=>({uid:'staff',role:'marketing'})},
    '@/lib/workspace':{currentWorkspace:async()=>'live-beta'},
    '@/lib/firebaseAdmin':{getWorkspaceDb:async()=>db},
    '@/lib/sms':sms,'@/lib/twilioSms':{senderReadiness:async()=>({ready:true})}
  });
  const open=async()=> (await route.GET(new Request('https://example.com/api/notifications/sms?resend=previous&mode=failed'))).json();
  assert.deepEqual((await open()).draft,{text:'Hello',selected:['betaWaitlist:contact'],offerId:'',total:1});
  blocks.push({id:digest(phone)});
  assert.deepEqual((await open()).draft.selected,[]);
});

test('shared inbox retains read replies and hides deleted messages even after a stale edit',async()=>{
  const id='SM'+'a'.repeat(32), other='SM'+'b'.repeat(32);
  const states=new Map();
  const collection={
    doc:key=>({set:async(fields,options)=>{
      assert.equal(options.merge,true);
      states.set(key,{...states.get(key),...fields});
    }}),
    select:()=>({get:async()=>({docs:[...states].map(([id,value])=>({id,data:()=>value}))})})
  };
  let uid='admin';
  const api=load("app/api/notifications/sms/replies/route.ts",{
    "@/lib/session":{getMissionControlSession:async()=>({uid})},
    "@/lib/workspace":{currentWorkspace:async()=>'live-beta'},
    "@/lib/twilioSms":{smsConfig:()=>({sender:{From:phone}})},
    "@/lib/firebaseAdmin":{getWorkspaceDb:async()=>({collection:()=>collection})},
    "@/lib/smsReplies":{readMessages:async()=>({messages:[{id,body:'private'},{id:other}],next:null})}
  });
  const post=body=>api.POST(new Request("https://example.com",{method:"POST",headers:{"content-type":"application/json","x-rydr-workspace":"live-beta"},body:JSON.stringify(body)}));
  const inbox=async()=> (await post({})).json();
  const unread=page=>page.messages.filter(m=>!page.seen.includes(m.id)).length;
  assert.equal((await post({id:'bad',action:'delete'})).status,400);
  assert.equal((await post({id,action:'archive'})).status,400);
  assert.equal(unread(await inbox()),2);
  await post({id,action:'read'});
  uid='marketing';
  const page=await inbox();
  assert.equal(page.messages.length,2);
  assert.equal(unread(page),1);
  await post({id,action:'unread'});
  assert.equal(unread(await inbox()),2);
  await post({id,action:'delete'});
  await post({id,action:'unread'});
  await post({id:other,action:'read'});
  const final=await inbox();
  assert.equal(unread(final),0);
  assert.deepEqual(final.messages,[{id:other}]);
  assert.equal(states.get(id).deletedBy,'marketing');
  assert.equal(states.get(id).body,undefined);
});

test('inline reply verifies the actual Twilio sender and rejects STOP and unrelated messages',async t=>{
  const inbox=load('lib/smsReplies.ts',{'server-only':{},'./twilioSms':twilio});
  const config={sid:'ACtest',token:'dummy',sender:{From:'+12025550100'}};
  const msg={sid:'SM1',account_sid:'ACtest',from:phone,to:config.sender.From,direction:'inbound',body:'Help?',date_sent:'2026-12-30T12:00:00Z'};
  const messages=[msg];
  t.mock.method(global,'fetch',async(url,opts)=>{
    assert.equal(new URL(url).hostname,'api.twilio.com');
    assert.equal(opts.method??'GET','GET');
    return Response.json({messages});
  });
  assert.equal(await inbox.verifyReplyTarget(config,phone,msg.sid),true);
  assert.equal(await inbox.verifyReplyTarget(config,'+14045550101',msg.sid),false);
  assert.equal(await inbox.verifyReplyTarget(config,phone,'SM2'),false);
  messages.push({...msg,sid:'SM2',body:' STOP ',date_sent:'2026-12-30T12:01:00Z'});
  assert.equal(await inbox.verifyReplyTarget(config,phone,msg.sid),false);
});

test('direct replies are staff-only, audited, suppression-aware and protected from replay',async()=>{
  const id='SM'+'c'.repeat(32);
  const input={id,phone,text:'We can help.',requestId:crypto.randomUUID()};
  let staff=null,workspace='live-beta',suppressed=false,verified=true;
  const state={},audits=new Map(),calls=[];
  const db={
    collection:name=>({doc:key=>({name,key})}),
    runTransaction:fn=>fn({
      getAll:async(_state,_block,audit)=>[{data:()=>state},{exists:suppressed},{exists:audits.has(audit.key)}],
      create:(ref,data)=>audits.set(ref.key,data),
      set:(_,data)=>Object.assign(state,data)
    }),
    batch:()=>({update:(ref,data)=>Object.assign(audits.get(ref.key),data),set:(_,data)=>Object.assign(state,data),commit:async()=>{}})
  };
  const route=load('app/api/notifications/sms/replies/send/route.ts',{
    '@/lib/session':{getMissionControlSession:async()=>staff},
    '@/lib/workspace':{currentWorkspace:async()=>workspace},
    '@/lib/firebaseAdmin':{getWorkspaceDb:async()=>db},
    '@/lib/sms':sms,'@/lib/smsReplies':{verifyReplyTarget:async()=>verified},
    '@/lib/twilioSms':{smsConfig:()=>({sender:{From:'+12025550100'}}),senderReadiness:async()=>({ready:true}),
      sendText:async(_,to,body)=>{calls.push({to,body});return {status:'accepted',sid:'SMsent'}}}
  });
  const post=async(extra={})=>route.POST(new Request('https://example.com',{method:'POST',headers:{'x-rydr-workspace':workspace,'content-type':'application/json'},body:JSON.stringify({...input,...extra})}));
  assert.equal((await post()).status,403);
  staff={uid:'marketing'};workspace='test';
  assert.equal((await post()).status,403);
  workspace='live-beta';
  assert.equal((await post({text:'  '})).status,400);
  suppressed=true;assert.equal((await post()).status,409);suppressed=false;
  state.deleted=true;assert.equal((await post()).status,409);state.deleted=false;
  verified=false;assert.equal((await post()).status,409);verified=true;
  assert.equal((await post()).status,200);
  assert.equal(state.read,true);
  assert.equal(state.replyId,'SMsent');
  assert.equal((await post({previousId:'SMsent'})).status,409);
  assert.equal((await post({requestId:crypto.randomUUID()})).status,409);
  assert.deepEqual(calls,[{to:phone,body:sms.smsBody(input.text)}]);
  assert.equal(audits.size,1);
});
