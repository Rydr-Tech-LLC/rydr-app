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

const db = {
  collection: (path) => ({
    doc: (id) => ({ path: `${path}/${id}`, collection: (name) => db.collection(`${path}/${id}/${name}`),
      set: async (update) => write(`${path}/${id}`, update) }),
  }),
  runTransaction: async (apply) => apply({
    get: async ({ path }) => {
      const data = records[workspace].get(path);
      return { exists: Boolean(data), data: () => data };
    },
    set: ({ path }, update) => write(path, update),
  }),
};

function write(path, update) {
  records[workspace].set(path, { ...records[workspace].get(path), ...update });
}

const load = Module._load;
Module._load = function (id, parent, ...args) {
  if (id === '@/lib/missionControlAccess') return access;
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
const { POST } = require('../app/api/waitlist/[id]/decision/route.ts');
Module._load = load;

function seed(role, status) {
  session = role ? { role, uid: `uid-${role}`, email: `${role}@rydr-go.com` } : null;
  records = {
    test: new Map([['betaWaitlist/rider', { ...applicant, status }]]),
    'live-beta': new Map([['betaWaitlist/rider', { ...applicant, status }]]),
  };
  deliveries = [];
  audits = [];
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
