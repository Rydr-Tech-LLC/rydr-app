const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const ts=require('typescript');const Module=require('node:module');
require.extensions['.ts']=(mod,file)=>mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const original=Module._load;Module._load=function(id,parent,...args){if(id==='@/lib/missionControlAccess')return{MISSION_CONTROL_PATH_HEADER:'x-mission-control-path'};return original.call(this,id,parent,...args)};
const {NextRequest}=require('next/server');const {proxy}=require('../proxy.ts');
function request(path,headers={},method='GET'){return new NextRequest('https://mc.example'+path,{headers,method})}
test('workspace URL pins data context and strips spoofed context headers',()=>{const r=proxy(request('/workspaces/live-beta/drivers',{'x-rydr-workspace':'test'}));assert.equal(r.headers.get('x-middleware-request-x-rydr-workspace'),'live-beta');assert.equal(r.headers.get('x-middleware-request-x-mission-control-path'),'/drivers');assert.equal(r.headers.get('x-middleware-rewrite'),'https://mc.example/drivers')});
test('two browser tabs retain independent API workspace contexts',()=>{for(const id of ['test','live-beta']){const r=proxy(request('/api/promotions',{referer:`https://mc.example/workspaces/${id}/promotions`},'POST'));assert.equal(r.headers.get('x-middleware-request-x-rydr-workspace'),id)}});
test('missing or foreign API context fails instead of silently writing Test',()=>{assert.equal(proxy(request('/api/promotions',{},'POST')).status,400);assert.equal(proxy(request('/api/promotions',{referer:'https://attacker.example/workspaces/live-beta/promotions'},'POST')).status,400)});
test('public waitlist enters Live Beta; legacy portal links enter Test explicitly',()=>{const r=proxy(request('/api/waitlist',{},'POST'));assert.equal(r.headers.get('x-middleware-request-x-rydr-workspace'),'live-beta');assert.equal(proxy(request('/drivers')).headers.get('location'),'https://mc.example/workspaces/test/drivers')});

test('homepage analytics preflight and POST use the live workspace',()=>{
  for(const method of ['POST','OPTIONS']){
    const r=proxy(request('/api/waitlist/events',{},method));
    assert.equal(r.headers.get('x-middleware-request-x-rydr-workspace'),'live-beta');
  }
});
const {totals,visitKey}=require('../lib/conversions.ts');
test('conversion counts visits separately from new applications and excludes recent incomplete forms from abandonment',()=>{
  const now=2000000,last={toMillis:()=>0},start=last;
  const data=totals([{last,start,submitted:last,newRider:last,newDriver:last,rider:last,driver:last},
    {last,start,submitted:last},{last,start},{last:{toMillis:()=>now},start}],now);
  assert.equal(data.visits,4);
  assert.equal(data.rate,'25.0%');
  assert.equal(data.applications,2);
  assert.equal(data.completed,2);
  assert.equal(data.clicks,1);
  assert.equal(data.abandoned,1);
  assert.equal(totals([]).rate,'—');
});
test('analytics uses random visit IDs and whitelisted channels only',()=>{
  assert.equal(visitKey('alex@example.com','instagram'),null);
  const id=crypto.randomUUID();
  assert.deepEqual(visitKey(id,'facebook'),{id,channel:'facebook'});
  assert.equal(visitKey(id,'anything else').channel,'other');
});
test('page views, visits and conversion chart buckets stay separate',()=>{
  const {visitSeries}=require('../lib/conversions.ts');
  const now=Date.now(),hour=3600000;
  const rows=[{first:{toMillis:()=>now-hour*23.5},pageViews:3},{first:{toMillis:()=>now-1},pageViews:2}];
  assert.equal(totals(rows,now).visits,2);
  assert.equal(totals(rows,now).pageViews,5);
  const series=visitSeries(rows,now,1);
  assert.equal(series.length,24);
  assert.equal(series[0].count,1);
  assert.equal(series[23].count,1);
  assert.equal(visitSeries(rows,now,7)[6].count,2);
});
