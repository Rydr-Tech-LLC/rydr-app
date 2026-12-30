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
test('SMS route enforces live admin access, refreshes consent, deduplicates phones and suppresses replay', async () => {
  let admin = false, workspace = 'test', calls = 0;
  const seen = new Set();
  const reference = id => ({id,update:async()=>{},collection:()=>({doc:()=>({create:async()=>{}})})});
  const db = {collection:()=>({doc:reference}),runTransaction:fn=>fn({
    get:async ref=>({exists:seen.has(ref.id)}),
    create:ref=>seen.add(ref.id),
    getAll:async (...refs)=>refs.map(({id})=>({id,data:()=>entry,updateTime:{toMillis:()=>123}}))
  })};
  const route = load('app/api/notifications/sms/route.ts', {
    '@/lib/session':{getAdminSession:async()=>admin && {uid:'staff'}},
    '@/lib/workspace':{currentWorkspace:async()=>workspace},
    '@/lib/firebaseAdmin':{getWorkspaceDb:async()=>db},
    '@/lib/sms':sms, '@/lib/twilioSms':{smsConfig:()=>({}),senderReadiness:async()=>({ready:true}),sendText:async()=>{calls++;return {status:'accepted'}}}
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
  assert.equal((await send()).status,200);
  assert.equal((await send()).status,409);
  assert.equal(calls,1);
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
