const test = require('node:test');
const assert = require('node:assert/strict');
const firebase = require('../src/config/firebase');
let currentDb;
firebase.getFirestore = () => currentDb;
const { transitionRide } = require('../src/services/rideLifecycleService');
const { setDriverRequestPreference } = require('../src/services/driverPresenceService');
const { promoteNextQueuedRide } = require('../src/services/driverQueueService');
const stamp = ms => firebase.admin.firestore.Timestamp.fromMillis(ms);
class Ref {
  constructor(db, path) { this.db = db; this.path = path; this.id = path.split('/').at(-1); }
  collection(name) { return new Query(this.db, `${this.path}/${name}`); }
  async set(value) { this.db.values.set(this.path, {...this.db.values.get(this.path), ...value}); }
  async get() { const value = this.db.values.get(this.path); return { exists: value != null, data: () => value, id: this.id, ref: this }; }
}
class Query {
  constructor(db, path, filters = []) { Object.assign(this, { db, path, filters }); }
  doc(id) { return new Ref(this.db, `${this.path}/${id}`); }
  where(field, op, value) { return new Query(this.db, this.path, [...this.filters, [field, op, value]]); }
  limit() { return this; }
  async get() {
    const docs = [];
    for (const [path, value] of this.db.values) {
      if (path.split('/').length !== this.path.split('/').length + 1 || !path.startsWith(`${this.path}/`)) continue;
      if (this.filters.every(([f, op, v]) => op === 'in' ? v.includes(value[f]) : value[f] === v)) docs.push(await new Ref(this.db, path).get());
    }
    return { docs, empty: docs.length === 0 };
  }
}
class Db {
  constructor(values) { this.values = new Map(Object.entries(values)); this.tail = Promise.resolve(); }
  collection(name) { return new Query(this, name); }
  async runTransaction(callback) {
    const previous = this.tail; let unlock;
    this.tail = new Promise(resolve => { unlock = resolve; });
    await previous;
    try {
      const writes = [];
      const tx = { get: ref => ref.get(), set: (ref, value, options) => writes.push([ref, value, options]),
        create: (ref, value) => { if (this.values.has(ref.path)) throw new Error('already_exists'); writes.push([ref, value]); } };
      const result = await callback(tx);
      for (const [ref, value, options] of writes) this.values.set(ref.path, { ...(options?.merge ? this.values.get(ref.path) : {}), ...value });
      return result;
    } finally { unlock(); }
  }
}
function fixture() {
  const now = Date.now();
  const request = { riderId: 'rider1', driverId: 'driver1', rideType: 'go', status: 'pending', dispatchStatus: 'offered',
    authorizationPolicy: 'estimate_hold_v1', authorizationStatus: 'authorized', offerExpiresAt: stamp(now + 60000),
    driverMinimumFareCents: 700, driverRatePerMileCents: 100, driverRatePerMinuteCents: 25,
    backendRouteProvider: 'apple_maps', backendDistanceMeters: 1000, backendDurationSeconds: 300,
    backendDistanceMiles: 0.62, backendDurationMinutes: 5 };
  currentDb = new Db({ 'drivers/driver1': { isApproved: true, driverSignupCompleted: true, tierRates: { go: { minimumFare: 99, perMile: 99, perMinute: 99 } } },
    'driver_status/driver1': { isOnline: true, availabilityStatus: 'available', presenceExpiresAt: stamp(now + 60000) },
    'rideRequests/ride1': { ...request }, 'rideRequests/ride2': { ...request, riderId: 'rider2' }, 'rideRequests/ride3': { ...request, riderId: 'rider3' } });
  return currentDb;
}
const routeProvider = async () => ({ route: { distanceMeters: 1300, durationSeconds: 120 } });
function finalLeg(db) {
  Object.assign(db.values.get('rides/ride1'), { status: 'inProgress', rideStartedAt: stamp(Date.now()),
    driverLocation: { lat: 33, lng: -84, updatedAt: stamp(Date.now()) }, dropoffCoordinate: { lat: 33.01, lng: -84 } });
  Object.assign(db.values.get('rideRequests/ride2'), { queueOffer: true, pickupCoordinate: { lat: 33.02, lng: -84 } });
}
const accept = (rideId, requestId) => transitionRide({ rideId, uid: 'driver1', action: 'driver_accept', requestId, queued: false, routeProvider });
test('simultaneous accepts cannot queue during pickup', async () => {
  const db = fixture();
  const results = await Promise.allSettled([accept('ride1', 'request-0001'), accept('ride2', 'request-0002')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /not eligible/);
});
test('final leg allows exactly one queue regardless of client flags', async () => {
  const db = fixture();
  await accept('ride1', 'request-0001');
  finalLeg(db);
  await accept('ride2', 'request-0002');
  const ride = db.values.get('rides/ride2');
  assert.equal(ride.driverQueueStatus, 'queued');
  assert.equal(ride.queueEstimate.durationSeconds, 300);
  await assert.rejects(accept('ride3', 'request-0003'), /already has a queued ride/);
});
test('stopping requests blocks an already delivered offer at the backend', async () => {
  fixture();
  await setDriverRequestPreference({ uid: 'driver1', stopRequestsAfterRide: true });
  await assert.rejects(accept('ride1', 'request-0001'), /not accepting requests/);
});
test('acceptance preserves the quote instead of replacing it with current driver rates', async () => {
  const db = fixture(); await accept('ride1', 'request-0001');
  assert.equal(db.values.get('rides/ride1').driverRatePerMileCents, 100);
  assert.equal(db.values.get('rides/ride1').driverMinimumFareCents, 700);
});
test('new dispatch requires authorization even if an offer was published incorrectly', async () => {
  const db = fixture(); db.values.get('rideRequests/ride1').authorizationStatus = 'failed';
  await assert.rejects(accept('ride1', 'request-0001'), /authorization is required/);
});
test('server rejects arrival without a recent location near pickup', async () => {
  const db = fixture(); await accept('ride1', 'request-0001');
  await assert.rejects(transitionRide({ rideId: 'ride1', uid: 'driver1', action: 'arrive_pickup', requestId: 'arrive-0001' }), /recent driver location/);
  Object.assign(db.values.get('rides/ride1'), { driverLocation: { lat: 33.75, lng: -84.39, updatedAt: stamp(Date.now()) }, pickupCoordinate: { lat: 33.75, lng: -84.39 } });
  await transitionRide({ rideId: 'ride1', uid: 'driver1', action: 'arrive_pickup', requestId: 'arrive-0002' });
  const ride = db.values.get('rides/ride1');
  assert.equal(ride.pickupPaidWaitStartedAt.toMillis() - ride.arrivedAtPickupAt.toMillis(), 180000);
});
test('paid waiting cannot begin early or reset after another request ID', async () => {
  const db = fixture(); const now = Date.now();
  db.values.set('rides/ride1', { ...db.values.get('rideRequests/ride1'), status: 'arrivedAtPickup', arrivedAtPickupAt: stamp(now) });
  await assert.rejects(transitionRide({ rideId: 'ride1', uid: 'driver1', action: 'start_paid_wait', requestId: 'waiting-0001' }), /has not ended/);
  Object.assign(db.values.get('rides/ride1'), { arrivedAtPickupAt: stamp(now - 600000), pickupPaidWaitStartedAt: stamp(now - 420000) });
  await transitionRide({ rideId: 'ride1', uid: 'driver1', action: 'start_paid_wait', requestId: 'waiting-0002' });
  await transitionRide({ rideId: 'ride1', uid: 'driver1', action: 'start_paid_wait', requestId: 'waiting-0003' });
  assert.equal(db.values.get('rides/ride1').pickupPaidWaitStartedAt.toMillis(), now - 420000);
});
test('an accepted queued ride can be promoted after stopping new requests', async () => {
  const db = fixture(); await accept('ride1', 'request-0001'); finalLeg(db); await accept('ride2', 'request-0002');
  db.values.get('rides/ride1').status = 'completed';
  await setDriverRequestPreference({ uid: 'driver1', stopRequestsAfterRide: true });
  const result = await promoteNextQueuedRide({ driverId: 'driver1', requestId: 'promote-0001', db });
  assert.equal(result.rideId, 'ride2');
  assert.equal(db.values.get('rides/ride2').driverQueueStatus, 'active');
});

test('monitor refreshes queue time without promoting and handles a new stop', async () => {
  const db = fixture();
  await accept('ride1','request-0001');
  finalLeg(db);
  await accept('ride2','request-0002');
  const sweep = () => promoteNextQueuedRide({driverId:'driver1',requestId:'monitor-0001',db,monitor:true,
    routeProvider:async()=>({route:{distanceMeters:1000,durationSeconds:310}})});
  assert.equal((await sweep()).promoted,false);
  assert.equal(db.values.get('rides/ride2').queueEstimate.durationSeconds,680);
  assert.equal(db.values.get('rides/ride2').queueDelayed,true);
  db.values.get('rides/ride1').status = 'navigatingToStop';
  await sweep();
  assert.equal(db.values.get('rides/ride2').queueEstimate,null);
  assert.equal(db.values.get('rides/ride2').driverQueueStatus,'queued');
});

test('driver cannot accept a previously valid queue offer after route changes', async () => {
  const db = fixture();
  await accept('ride1','request-0001');
  finalLeg(db);
  db.values.get('rides/ride1').status = 'navigatingToStop';
  await assert.rejects(accept('ride2','request-0002'),/not eligible/);
});

test('promotion rechecks the actual pickup route after cancellation', async () => {
  const db = fixture();
  await accept('ride1','request-0001');
  finalLeg(db);
  await accept('ride2','request-0002');
  db.values.get('rides/ride1').status = 'riderCancelled';
  db.values.get('rides/ride2').queueRequiresRecheck = true;
  db.values.get('driver_status/driver1').location = {lat:33,lng:-84,updatedAt:stamp(Date.now())};
  const result = await promoteNextQueuedRide({driverId:'driver1',requestId:'recheck-0001',db,routeProvider});
  assert.equal(result.promoted,true);
  assert.equal(db.values.get('rides/ride2').pickupEstimate.durationSeconds,120);
});

test('cancelling the active trip releases an unreachable queue without charging the waiting rider', async () => {
  const db = fixture();
  await accept('ride1','request-0001');
  finalLeg(db);
  await accept('ride2','request-0002');
  await transitionRide({rideId:'ride1',action:'rider_cancel',uid:'rider1',requestId:'cancel-current-01'});
  assert.equal(db.values.get('rides/ride2').queueRequiresRecheck,true);
  db.values.get('driver_status/driver1').location = {lat:33,lng:-84,updatedAt:stamp(Date.now())};
  const result = await promoteNextQueuedRide({driverId:'driver1',requestId:'recheck-0002',db,
    routeProvider:async()=>({route:{distanceMeters:9000,durationSeconds:400}})});
  assert.equal(result.promoted,false);
  const released = db.values.get('rides/ride2');
  assert.equal(released.queueReleased,true);
  assert.equal(released.finalRiderChargeCents,0);
});

const { submitRideRating } = require('../src/services/rideRatingService');
const safety = require('../src/services/ridePairSafety');
async function completeWithRating(queue) {
  const db = fixture();
  db.values.set('riders/rider1', {});
  await accept('ride1','request-0001');
  finalLeg(db);
  if (queue) await accept('ride2','request-0002');
  db.values.get('rides/ride1').driverLocation.lat = 33.01;
  await transitionRide({rideId:'ride1',uid:'driver1',action:'complete',requestId:'complete-0001',ratingHandoff:true});
  assert.equal(await safety.pendingRating(db,'driver1'),'ride1');
  return db;
}

test('driver rating gates both manual and maintenance promotion, rider rating cannot release it', async () => {
  const db = await completeWithRating(true);
  const promote = monitor => promoteNextQueuedRide({driverId:'driver1',db,requestId:'handoff-001',monitor});
  assert.equal((await promote(false)).promoted,false);
  await submitRideRating({rideId:'ride1',actorUid:'rider1',payload:{rating:3}});
  assert.equal((await promote(true)).promoted,false);
  assert.equal(db.values.get('rides/ride2').driverQueueStatus,'queued');
  await assert.rejects(submitRideRating({rideId:'ride1',actorUid:'rider1',payload:{skip:true}}));
  await assert.rejects(submitRideRating({rideId:'ride1',actorUid:'driver1',payload:{rating:6}}));
  assert.equal(await safety.pendingRating(db,'driver1'),'ride1');
  await submitRideRating({rideId:'ride1',actorUid:'driver1',payload:{rating:5}});
  assert.equal((await promote(false)).rideId,'ride2');
  assert.equal(await safety.blocked(db,'driver1','rider1'),true);
  assert.equal(await safety.blocked(db,'driver1','rider2'),false);
});

for (const queued of [true,false]) test('skip releases the hold without writing a rating, queued='+queued, async () => {
  const db = await completeWithRating(queued);
  if (!queued) await assert.rejects(accept('ride3','request-0003'));
  const skip = () => submitRideRating({rideId:'ride1',actorUid:'driver1',payload:{skip:true}});
  await skip();
  await skip();
  assert.equal(await safety.pendingRating(db,'driver1'),null);
  assert.equal(db.values.has('riderRatings/ride1'),false);
  assert.equal(await safety.blocked(db,'driver1','rider1'),false);
  if (queued) assert.equal((await promoteNextQueuedRide({driverId:'driver1',db,requestId:'skip-0001'})).promoted,true);
  else await accept('ride3','request-0003');
});

for (const actorUid of ['driver1','rider1']) test(actorUid+' low ratings block both roles permanently and reject stale offers', async () => {
  for (const rating of [1,2,3,4,5,null]) {
    const db = fixture();
    db.values.set('rides/past',{status:'completed',driverId:'driver1',riderId:'rider1'});
    db.values.set('riders/rider1',{});
    const submit = value => submitRideRating({rideId:'past',actorUid,payload:{rating:value,feedback:'Comment'}});
    await submit(rating);
    await submit(5);
    const blocked = rating !== null && rating <= 3;
    assert.equal(await safety.blocked(db,'driver1','rider1'),blocked);
    assert.equal(await safety.blocked(db,'rider1','driver1'),blocked);
    if (blocked) {
      await assert.rejects(accept('ride1','request-0001'));
      const {selectScheduledDriver} = require('../src/services/scheduledRideService');
      db.values.set('scheduledRideRequests/future',{riderId:'rider1',status:'awaitingRiderSelection'});
      await assert.rejects(selectScheduledDriver({db,driverId:'driver1',riderId:'rider1',requestId:'future'}),/no longer available/);
    }
  }
});

test('late low rating releases a previously accepted pickup without a charge', async () => {
  const db = fixture();
  await accept('ride1','request-0001');
  db.values.set('rides/earlier',{status:'completed',driverId:'driver1',riderId:'rider1'});
  await submitRideRating({rideId:'earlier',actorUid:'rider1',payload:{rating:2}});
  await assert.rejects(transitionRide({rideId:'ride1',uid:'driver1',action:'start_navigation',requestId:'navigation-01'}),/no longer available/);
  await safety.releaseBlockedPickups(db);
  assert.equal(db.values.get('rides/ride1').status,'adminCancelled');
  assert.equal(db.values.get('rides/ride1').finalRiderChargeCents,0);
  assert.equal(await safety.blocked(db,'driver1','rider1'),true);
});
test('late low rating does not cancel a passenger already in transit', async () => {
  const db = fixture();
  await accept('ride1','request-0001');
  finalLeg(db);
  db.values.set('rides/earlier',{status:'completed',driverId:'driver1',riderId:'rider1'});
  await submitRideRating({rideId:'earlier',actorUid:'rider1',payload:{rating:1}});
  await safety.releaseBlockedPickups(db);
  assert.equal(db.values.get('rides/ride1').status,'inProgress');
});

test('favorites are private, capped, removable and subject to driver preference and pair blocks', async () => {
  const {favorites,canTarget,idsFor,favoritePreference} = require('../src/services/favoriteDriverService');
  const db = fixture();
  db.getAll = (...refs) => Promise.all(refs.map(ref=>ref.get()));
  db.values.set('rides/past',{status:'completed',driverId:'driver1',riderId:'rider1'});
  db.values.set('riders/rider1',{});
  Object.assign(db.values.get('drivers/driver1'),{accountStatus:'active',rateCardUpdatedAt:stamp(Date.now())});
  const location = {lat:33,lng:-84};
  Object.assign(db.values.get('driver_status/driver1'),{location,selectedRideTypes:['Rydr Go']});
  const save = () => submitRideRating({rideId:'past',actorUid:'rider1',payload:{rating:5,favoriteDriver:true}});
  await save();
  await save();
  assert.deepEqual(await idsFor(db,'rider1'),['driver1']);
  assert.equal(db.values.get('driverRatings/past').favoriteDriver,undefined);
  assert.equal(db.values.get('rides/past').riderDriverRating.favoriteDriver,undefined);
  assert.equal(await canTarget(db,'rider2','driver1'),false);
  const list = async miles => (await favorites('rider1',{location},db,async()=>({route:{durationSeconds:60,distanceMeters:miles*1609.344}}))).drivers[0];
  const nearby = await list(10);
  assert.equal(nearby.status,'nearby');
  assert.deepEqual(Object.keys(nearby).sort(),['id','name','photo','rating','rideTypes','status','vehicle']);
  assert.equal((await list(10.01)).status,'outside');
  await favoritePreference('driver1',false,db);
  assert.equal(await canTarget(db,'rider1','driver1'),false);
  await favoritePreference('driver1',true,db);
  assert.equal(await canTarget(db,'rider1','driver1'),true);
  await favorites('rider1',{removeId:'driver1'},db);
  assert.deepEqual(await idsFor(db,'rider1'),[]);
  db.values.set('favoriteDriverLists/rider1',{ids:Array.from({length:10},(_,i)=>'other'+i)});
  await assert.rejects(save(),/full/);
  db.values.delete('favoriteDriverLists/rider1');
  await save();
  await submitRideRating({rideId:'past',actorUid:'driver1',payload:{rating:3}});
  await save();
  assert.deepEqual(await idsFor(db,'rider1'),[]);
});

test('favorite acceptance rechecks opt-out and preserves exclusive booking on recovery', async () => {
  for (const enabled of [false,true]) {
    const db = fixture();
    db.values.set('favoriteDriverLists/rider1',{ids:['driver1']});
    db.values.set('favoriteDriverPreferences/driver1',{enabled});
    Object.assign(db.values.get('driver_status/driver1'),{location:{lat:33,lng:-84},selectedRideTypes:['go']});
    Object.assign(db.values.get('rideRequests/ride1'),{favoriteRequest:true,favoriteOnly:true,pickupCoordinate:{lat:33.01,lng:-84}});
    if (!enabled) await assert.rejects(accept('ride1','request-0001'),/not eligible/);
    else {
      await accept('ride1','request-0001');
      assert.equal(db.values.get('rides/ride1').favoriteOnly,true);
    }
  }
});
