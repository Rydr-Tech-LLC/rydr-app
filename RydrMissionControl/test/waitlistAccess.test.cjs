const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const ts = require('typescript');

require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, file);

const { NextRequest } = require('next/server');
const access = require('../lib/missionControlAccess.ts');
const applicant = { email: 'rider@example.com', role: 'rider', phoneNumber: '4045550100' };
let session;
let workspace;
let records;
let deliveries;
let audits;
let discordEnabled;

const db = {
  collection: (path) => ({
    doc: (id) => ({ path: `${path}/${id}`, collection: (name) => db.collection(`${path}/${id}/${name}`),
      set: async (update) => write(`${path}/${id}`, update) }),
  }),
  runTransaction: async (apply) => apply({
    get: async ({ path }) => {
      const data = records[workspace].get(path);
      return { exists: Boolean(data), data: () => data, updateTime: {toMillis:()=>42} };
    },
    set: ({ path }, update) => write(path, update),
    delete: ({ path }) => records[workspace].delete(path),
    create: ({ path }, update) => write(path, update),
  }),
};

function write(path, update) {
  records[workspace].set(path, { ...records[workspace].get(path), ...update });
}

const load = Module._load;
Module._load = function (id, parent, ...args) {
  if (id === '@/lib/missionControlAccess') return access;
  if (id === '@/lib/workspace') return { currentWorkspace: async () => workspace };
  if (id === 'server-only') return {};
  if (id === '@/lib/discordBetaInvite') {
    const invite = load.call(this, '../lib/discordBetaInvite.ts', module, ...args);
    return { ...invite, discordVerificationUrl: () => discordEnabled ? new URL('https://verify.example/discordBetaVerification') : null };
  }
  if (id === '@/lib/session') return { getMissionControlSession: async () => session };
  if (id === '@/lib/firebaseAdmin') return { getWorkspaceDb: async () => db };
  if (id === '@/lib/auditLog') return { writeAuditLog: async (entry) => audits.push(entry) };
  if (id === '@/src/services/notifications/NotificationService') {
    return { notificationService: { sendBetaApproval: async (entry) => {
      deliveries.push({ workspace, ...entry });
      return { ok: true, providerMessageId: workspace === 'test' ? 'simulated-test-email' : 'live-email' };
    } } };
  }
  return load.call(this, id, parent, ...args);
};
const { proxy } = require('../proxy.ts');
const { POST, DELETE } = require('../app/api/waitlist/[id]/decision/route.ts');
Module._load = load;

function seed(role, status) {
  session = role ? { role, uid: `uid-${role}`, email: `${role}@rydr-go.com` } : null;
  records = {
    test: new Map([['betaWaitlist/rider', { ...applicant, status }]]),
    'live-beta': new Map([['betaWaitlist/rider', { ...applicant, status }]]),
  };
  deliveries = [];
  audits = [];
  discordEnabled = false;
}

function decide(selectedWorkspace, decision, reason) {
  const request = new NextRequest('https://mc.example/api/waitlist/rider/decision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rydr-workspace': selectedWorkspace },
    body: JSON.stringify({ decision, reason }),
  });
  workspace = proxy(request).headers.get('x-middleware-request-x-rydr-workspace');
  return POST(request, { params: Promise.resolve({ id: 'rider' }) });
}

test('Marketing can open the waitlist in either workspace', () => {
  for (const selected of ['test', 'live-beta']) {
    const request = new NextRequest(`https://mc.example/workspaces/${selected}/waitlist`);
    const routing = proxy(request);
    assert.equal(routing.headers.get('x-middleware-request-x-rydr-workspace'), selected);
    assert.equal(access.canAccessMissionControlPath('marketing', routing.headers.get('x-middleware-request-x-mission-control-path')), true);
  }
  assert.equal(access.canAccessMissionControlPath('marketing', '/beta-testers'), false);
});

test('Marketing approval updates the selected workspace and records the reviewer', async () => {
  for (const selected of ['test', 'live-beta']) {
    seed('marketing');
    const response = await decide(selected, 'approved');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).emailStatus, selected === 'test' ? 'simulated' : 'sent');
    assert.equal(records[selected].get('betaWaitlist/rider').reviewedBy, session.uid);
    assert.equal(records[selected].get('betaInvites/rider/phones/+14045550100').status, 'approved');
    const other = selected === 'test' ? 'live-beta' : 'test';
    assert.equal(records[other].get('betaWaitlist/rider').status, undefined);
    assert.equal(records[other].size, 1);
    assert.deepEqual(deliveries.map((delivery) => delivery.workspace), [selected]);
    assert.equal(audits[0].adminUid, session.uid);
    assert.equal((await decide(selected, 'approved')).status, 409);
    assert.equal(deliveries.length, 1);
  }
});

test('Marketing cannot reject, reset, or override a rejection', async () => {
  seed('marketing', 'rejected');
  assert.equal((await decide('test', 'rejected', 'Reason')).status, 403);
  assert.equal((await decide('test', 'pending')).status, 403);
  assert.equal((await decide('test', 'approved')).status, 409);
  assert.equal(records.test.get('betaWaitlist/rider').status, 'rejected');
  assert.equal(records.test.size, 1);
  assert.equal(deliveries.length, 0);
  assert.equal(audits.length, 0);
});

test('Waitlist decisions require staff authentication and admins retain their review actions', async () => {
  seed(null, 'pending');
  assert.equal((await decide('test', 'approved')).status, 401);
  assert.equal(records.test.get('betaWaitlist/rider').status, 'pending');

  seed('admin', 'pending');
  assert.equal((await decide('test', 'rejected', 'Reason')).status, 200);
  assert.equal(records.test.get('betaWaitlist/rider').status, 'rejected');
  assert.equal((await decide('test', 'pending')).status, 200);
  assert.equal(records.test.get('betaWaitlist/rider').status, 'pending');
});

test('only Live Beta approval emails get a Discord claim and Firestore stores only its hash', async () => {
  seed('marketing', 'pending');
  discordEnabled = true;
  assert.equal((await decide('test', 'approved')).status, 200);
  assert.equal(deliveries[0].discordClaim, undefined);
  const result = await decide('live-beta', 'approved');
  assert.equal(result.status, 200);

  const { code, url } = deliveries[1].discordClaim;
  const hash = require('node:crypto').createHash('sha256').update(code).digest('hex');
  assert.equal(new URL(url).hash, `#${code}`);
  assert.equal(records['live-beta'].get('betaWaitlist/rider').discordClaimHash, hash);
  assert.equal(records['live-beta'].get(`betaDiscordClaims/${hash}`).waitlistId, 'rider');
  assert.equal((await result.text()).includes(code), false);
});

test('marketing navigation includes campaigns and promotion editing without opening unrelated tools',()=>{
  for (const path of ['/notifications','/promotions','/promotions/new','/promotions/example/edit'])
    assert.equal(access.canAccessMissionControlPath('marketing',path),true);
  for (const path of ['/promotions-other','/notifications-private','/drivers','/payments','/dashboard'])
    assert.equal(access.canAccessMissionControlPath('marketing',path),false);
});

async function removeRejected(revision=42) {
  workspace='live-beta';
  return DELETE(new NextRequest('https://mc.example/api/waitlist/rider/decision',{
    method:'DELETE', headers:{'x-rydr-workspace':workspace,'content-type':'application/json'},
    body:JSON.stringify({revision})
  }),{params:Promise.resolve({id:'rider'})});
}
test('only admins can delete a current rejected application',async()=>{
  for(const [role,status,revision,code] of [[null,'rejected',42,401],['marketing','rejected',42,403],
    ['admin','approved',42,409],['admin','pending',42,409],['admin','rejected',41,409]]){
    seed(role,status);
    assert.equal((await removeRejected(revision)).status,code);
    assert(records['live-beta'].has('betaWaitlist/rider'));
  }
});
test('delete removes only the matched rejected invite and application in the selected workspace',async()=>{
  for(const [waitlistId,status,keep] of [['rider','rejected',false],['other','rejected',true],['rider','approved',true]]){
    seed('admin','rejected');
    const live=records['live-beta'], path='betaInvites/rider/phones/+14045550100';
    live.set(path,{waitlistId,status});
    live.set('betaWaitlist/driver',{...applicant,role:'driver',status:'approved'});
    assert.equal((await removeRejected()).status,200);
    assert.equal(live.has(path),keep);
    assert(!live.has('betaWaitlist/rider'));
    assert(live.has('betaWaitlist/driver'));
    assert(records.test.has('betaWaitlist/rider'));
    assert([...live.entries()].some(([key,row])=>key.startsWith('audits/')&&row.targetId==='rider'));
    assert.equal((await removeRejected()).status,404);
    assert.equal(deliveries.length,0);
  }
});
