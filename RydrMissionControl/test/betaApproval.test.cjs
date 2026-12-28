const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const Module=require('node:module');
const ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,f);
const {betaApprovedTemplate}=require('../src/services/notifications/templates/betaApproved.ts');
const load=Module._load;
let NotificationService;
try {
 Module._load=function(id,parent,...args){
  if(id==='server-only'||id==='./EmailService')return {};
  return load.call(this,id,parent,...args);
 };
 ({NotificationService}=require('../src/services/notifications/NotificationService.ts'));
} finally {
 Module._load=load;
}
const appStoreUrl='https://apps.apple.com/us/app/testflight/id899247664';
const links={riderTestFlightUrl:'https://testflight.apple.com/join/m7YMYqCn',driverTestFlightUrl:'https://testflight.apple.com/join/vGTnKeBV',discordInviteUrl:'https://discord.gg/nhFwpADkD7',discordChannelUrl:'https://discord.com/channels/1521954500498165840/1530594332778954923'};
function captureEmail(){
 const sent=[];
 const notifications=new NotificationService({sendEmail:async (email)=>{
  sent.push(email);
  return {ok:true,id:'test-message'};
 }});
 return {sent,notifications};
}
test('signup confirmation links to Apple TestFlight while the request is pending',async()=>{
 const {sent,notifications}=captureEmail();
 await notifications.sendWaitlistConfirmation({to:'tester@example.com',firstName:'Jordan'});
 assert.equal(sent.length,1);
 for(const content of [sent[0].html,sent[0].text]){
  assert.ok(content.includes(appStoreUrl));
  assert.match(content,/pending review/i);
  assert.doesNotMatch(content,/testflight\.apple\.com\/join\//);
  assert.doesNotMatch(content,/discord\.gg/);
 }
});
for(const role of ['rider','driver'])test(`${role} approval contains only the matching app and includes Discord join and support links`,()=>{
 const result=betaApprovedTemplate({...links,role,firstName:'<Tester>'});
 const own=role==='rider'?links.riderTestFlightUrl:links.driverTestFlightUrl;
 const other=role==='rider'?links.driverTestFlightUrl:links.riderTestFlightUrl;
 for(const content of [result.html,result.text]){assert.ok(content.includes(own));assert.ok(!content.includes(other));assert.ok(content.includes(links.discordInviteUrl));assert.ok(content.includes(links.discordChannelUrl));}
 assert.ok(result.html.includes('&lt;Tester&gt;'));assert.ok(!result.html.includes('<Tester>'));
});
test('both approval emails use the shared Rydr Live Beta Discord invite',async()=>{
 const {sent,notifications}=captureEmail();
 for(const role of ['rider','driver'])await notifications.sendBetaApproval({to:'tester@example.com',role});
 assert.equal(sent.length,2);
 for(const email of sent){
  for(const content of [email.html,email.text]){
   assert.ok(content.includes(links.discordInviteUrl));
   assert.ok(content.includes(links.discordChannelUrl));
   assert.match(content,/accept the invitation in TestFlight/);
  }
 }
});
test('approval and resend emails include the connection link and Discord fallback code',async()=>{
 const {sent,notifications}=captureEmail();
 const discordClaim={code:'a'.repeat(32),url:`https://verify.example/connect#${'a'.repeat(32)}`};
 const input={to:'tester@example.com',role:'rider',discordClaim};
 await notifications.sendBetaApproval(input);
 await notifications.resendDiscordBetaInvite(input);
 for(const email of sent){
  for(const content of [email.html,email.text]){
   assert.ok(content.includes(discordClaim.url));
   assert.ok(content.includes(discordClaim.code));
   assert.match(content,/\/verify/);
  }
 }
});
test('Discord alone is not treated as an available app download',()=>{
 const result=betaApprovedTemplate({role:'rider',discordInviteUrl:links.discordInviteUrl});
 for(const content of [result.html,result.text]){
  assert.match(content,/send the TestFlight download link/);
  assert.doesNotMatch(content,/accept the invitation in TestFlight/);
 }
});

test('new waitlist alerts go to the team without applicant contact details', async () => {
  const {sent, notifications} = captureEmail();
  for (const role of ['rider', 'driver']) {
    const input = {created:true, role, applicationId:role+'123', firstName:'Jordan',
      lastName:'Smith', email:'applicant@example.org', phoneNumber:'4045550100', source:'website'};
    const result = await notifications.sendWaitlistInternalAlert(input);
    assert.equal(result.providerMessageId, 'test-message');
    const mail = sent.at(-1);
    assert.deepEqual(mail.to, ['khris.nunnally@rydr-go.com','support@rydr-go.com','marketing@rydr-go.com']);
    assert.equal(mail.idempotencyKey, 'waitlist-new/'+input.applicationId);
    assert.ok(mail.subject.includes(role));
    for (const body of [mail.text,mail.html]) assert.ok(body.includes('/workspaces/live-beta/waitlist'));
    assert.doesNotMatch(JSON.stringify(mail), /Jordan|applicant@example|4045550100/);
    await notifications.sendWaitlistInternalAlert({...input, created:false});
    assert.equal(sent.at(-1).to, process.env.WAITLIST_INTERNAL_NOTIFY_EMAIL?.trim() || 'support@rydr-go.com');
  }
  assert.equal(sent.length, 4);
});
