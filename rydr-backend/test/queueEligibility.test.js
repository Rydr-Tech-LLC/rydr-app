const test = require("node:test");
const assert = require("node:assert/strict");
const { queueEstimate } = require("../src/services/queueEligibility");
const { closestDrivers } = require("../src/services/rideMatchService");
const now = Date.now();
const pickup = { lat: 33.2, lng: -84 };
const current = {
  status: "inProgress", rideStartedAt: true,
  driverLocation: { lat: 33, lng: -84, updatedAt: { toMillis: () => now } },
  dropoffCoordinate: { lat: 33.1, lng: -84 }
};
function provider(first = 300, second = 240, miles = 4) {
  return async ({ origin, destination, departureDate }) => {
    const final = origin.latitude === 33.1;
    assert.equal(destination.latitude, final ? 33.2 : 33.1);
    assert.equal(Date.parse(departureDate), now + (final ? first + 60 : 0) * 1000);
    return { route: { durationSeconds: final ? second : first, distanceMeters: miles * 1609.344 } };
  };
}
test("only a confirmed final leg with recent telemetry qualifies", async () => {
  for (const status of ["accepted","enRouteToPickup","arrivedAtPickup","waitingForRider","navigatingToStop","arrivedAtStop","completed"]) {
    assert.equal(await queueEstimate({...current,status},pickup,provider(),now), null);
  }
  assert.equal(await queueEstimate({...current,rideStartedAt:null},pickup,provider(),now), null);
  assert.equal(await queueEstimate(current,pickup,provider(),now+90001), null);
  assert.equal(await queueEstimate(current,pickup,async()=>{throw Error("offline")},now), null);
});
test("inclusive five-minute, four-road-mile and combined ten-minute limits", async () => {
  assert.deepEqual(await queueEstimate(current,pickup,provider(),now), {durationSeconds:600,distanceMiles:4,calculatedAtMillis:now});
  for (const route of [provider(301,1),provider(300,241),provider(60,60,4.001)]) {
    assert.equal(await queueEstimate(current,pickup,route,now),null);
  }
});
test("manual cards reserve the third place for the fastest idle driver", () => {
  const candidates = [70,80,90,140,120].map((durationSeconds,i)=>({finishingRide:i<3, pickupEstimate:{durationSeconds}}));
  assert.deepEqual(closestDrivers(candidates),[candidates[0],candidates[1],candidates[4]]);
  assert.deepEqual(closestDrivers(candidates.slice(0,3)),candidates.slice(0,3));
});
