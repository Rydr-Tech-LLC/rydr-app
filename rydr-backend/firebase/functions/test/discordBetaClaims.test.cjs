const { test } = require('node:test');
const assert = require('node:assert/strict');
const { claimDiscordRole, claimHash } = require('../lib/services/discordBetaClaims.js');

const hash = claimHash('0123456789abcdef0123456789abcdef');
const applicant = { id: '1524506206113366189', username: 'beta-tester' };

function fixture(overrides = {}, expiry = Date.now() + 60_000) {
  const records = new Map([
    [`betaDiscordClaims/${hash}`, { waitlistId: 'application', expiresAt: { toMillis: () => expiry } }],
    ['betaWaitlist/application', { status: 'approved', role: 'driver', discordClaimHash: hash, ...overrides }],
  ]);
  const db = {
    collection: (name) => ({ doc: (id) => ({ id, key: `${name}/${id}` }) }),
    runTransaction: (apply) => apply({
      get: async (ref) => ({ data: () => records.get(ref.key) }),
      set: (ref, values) => records.set(ref.key, values),
      update: (ref, values) => {
        for (const [key, value] of Object.entries(values)) {
          const keys = key.split('.');
          const record = records.get(ref.key);
          const field = keys.pop();
          keys.reduce((current, part) => current[part], record)[field] = value;
        }
      },
    }),
  };
  return { db, records };
}

test('claim rejects expired, replaced, unapproved, and already-linked codes before granting Discord access', async () => {
  const expire = Date.now() - 1000;
  const cases = [fixture({}, expire), fixture({ discordClaimHash: 'new-hash' }), fixture({ status: 'rejected' }),
    fixture({ discordLink: { userId: '1530594332778954923' } })];
  for (const { db } of cases) {
    const forbidden = () => assert.fail('Discord role permissions changed');
    assert.equal(await claimDiscordRole(db, hash, applicant, forbidden, forbidden), null);
  }
});

test('a signed-in Discord user receives the approved role and can retry only for the same Discord account', async () => {
  const { db, records } = fixture();
  const assigned = [];
  const grant = (role) => assigned.push(role);
  const revoke = () => assert.fail('Discord role should stay assigned');
  assert.equal(await claimDiscordRole(db, hash, applicant, grant, revoke), 'driver');
  assert.equal(await claimDiscordRole(db, hash, { ...applicant, id: '1530594332778954923' }, grant, revoke), null);
  assert.equal(await claimDiscordRole(db, hash, applicant, grant, revoke), 'driver');
  assert.deepEqual(assigned, ['driver', 'driver']);
  assert.equal(records.get('betaWaitlist/application').discordLink.status, 'assigned');
});

test('a claim interrupted by revocation removes any Discord role it granted', async () => {
  const { db, records } = fixture({ role: 'rider' });
  const revoke = [];
  const grant = () => { records.get('betaWaitlist/application').status = 'rejected'; };
  assert.equal(await claimDiscordRole(db, hash, applicant, grant, (role) => revoke.push(role)), null);
  assert.deepEqual(revoke, ['rider']);
});
