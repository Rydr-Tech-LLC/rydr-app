const { test } = require("node:test");
const assert = require("node:assert/strict");
const { quoteRideStop, requestRideStop, decideRideStop } = require("../src/services/rideStopService");
const { calculateOutcome } = require("../src/services/rideFinancialService");

function fixture() {
  let now = 1_800_000_000_000;
  const ride = {
    riderId: "rider", driverId: "driver", status: "inProgress", rideType: "standard",
    dropoffCoordinate: { lat: 33.8, lng: -84.4 },
    driverLocation: { lat: 33.75, lng: -84.4, updatedAt: { toMillis: () => now } },
    backendDistanceMiles: 4.8, backendDurationMinutes: 12, driverRatePerMileCents: 165,
    driverRatePerMinuteCents: 40, driverMinimumFareCents: 600,
  };
  const records = new Map([["rides/ride", { ...ride }], ["rideRequests/ride", { ...ride }]]);
  const write = (path, patch) => records.set(path, { ...records.get(path), ...patch });
  const doc = (path) => ({
    collection: (name) => ({ doc: (id) => doc(`${path}/${name}/${id}`) }),
    get: async () => ({ data: () => records.get(path), exists: records.has(path) }),
    create: async (data) => records.set(path, data),
    path,
  });
  const db = {
    collection: (name) => ({ doc: (id) => doc(`${name}/${id}`) }),
    runTransaction: async (apply) => apply({ get: (ref) => ref.get(), update: (ref, data) => write(ref.path, data) }),
  };
  const args = { rideId: "ride", db, clock: () => now };
  const coordinate = { latitude: 33.77, longitude: -84.43 };
  const directions = async ({ origin, destination }) => ({ route: origin.longitude === destination.longitude
    ? { distanceMeters: 3_000, durationSeconds: 420 } : { distanceMeters: 2_000, durationSeconds: 300 } });
  return {
    quote: (uid = "rider") => quoteRideStop({ ...args, uid, payload: { name: "Coffee shop", coordinate }, directions }),
    request: (quoteId) => requestRideStop({ ...args, uid: "rider", quoteId }),
    decide: (requestId, decision, uid = "driver") => decideRideStop({ ...args, uid, requestId, decision }),
    ride: () => records.get("rides/ride"),
    requestRecord: () => records.get("rideRequests/ride"),
    setRide: (data) => write("rides/ride", data),
    advance: (millis) => { now += millis; },
  };
}

test("driver acceptance applies the quoted route and pricing to the ride and request", async () => {
  const trip = fixture();
  const quote = await trip.quote();
  assert.equal(quote.addedMeters, 1_000);
  assert.equal(quote.addedSeconds, 180);
  assert.ok(quote.driverAdjustmentCents > 0);
  assert.equal(trip.ride().stopChange, undefined);
  await trip.request(quote.id);
  assert.equal(trip.ride().stop, undefined);
  assert.equal(trip.ride().status, "inProgress");
  assert.equal((await trip.decide(quote.id, "accepted")).status, "accepted");
  assert.equal((await trip.decide(quote.id, "accepted")).status, "accepted");
  assert.equal(trip.ride().stop, "Coffee shop");
  assert.equal(trip.ride().status, "navigatingToStop");
  assert.equal(trip.requestRecord().backendDistanceMiles, quote.revisedMiles);
  assert.equal(calculateOutcome(trip.ride()).grossChargeCents, quote.estimatedRiderTotalCents);
  await assert.rejects(trip.quote(), { statusCode: 409 });
});

test("decline and expiry preserve the original navigation and fare", async () => {
  const trip = fixture();
  const first = await trip.quote();
  await trip.request(first.id);
  await assert.rejects(trip.decide(first.id, "accepted", "other-driver"), { statusCode: 403 });
  await trip.decide(first.id, "declined");
  assert.equal(trip.ride().stopChange.status, "declined");
  assert.equal(trip.ride().stop, undefined);
  assert.equal(trip.ride().backendDistanceMiles, 4.8);
  const second = await trip.quote();
  await trip.request(second.id);
  trip.advance(120_001);
  await assert.rejects(trip.decide(second.id, "accepted"), { statusCode: 409 });
  assert.equal(trip.requestRecord().status, "inProgress");
  assert.equal(trip.ride().stop, undefined);
});

test("only the rider can quote and a pending or completed trip cannot take a stale request", async () => {
  const trip = fixture();
  await assert.rejects(trip.quote("other-rider"), { statusCode: 403 });
  const first = await trip.quote();
  const second = await trip.quote();
  trip.advance(60_001);
  await assert.rejects(trip.request(first.id), { statusCode: 409 });
  await assert.rejects(trip.request(second.id), { statusCode: 409 });
  const active = await trip.quote();
  await trip.request(active.id);
  await assert.rejects(trip.quote(), { statusCode: 409 });
  trip.setRide({ status: "completed" });
  await assert.rejects(trip.decide(active.id, "accepted"), { statusCode: 409 });
});
