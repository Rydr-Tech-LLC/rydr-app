const { randomUUID } = require("node:crypto");
const { admin, getFirestore } = require("../config/firebase");
const { getDirections } = require("./appleMapsService");
const { coordinateFrom } = require("./rideRouteService");
const { calculateOutcome } = require("./rideFinancialService");

const metersPerMile = 1609.344;
const quoteLifetimeMs = 60_000;
const requestLifetimeMs = 120_000;

function routeDimensions(ride) {
  return {
    miles: Number(ride.backendDistanceMiles ?? ride.estimatedDistanceMiles ?? ride.distanceMiles),
    minutes: Number(ride.backendDurationMinutes ?? ride.estimatedDurationMinutes ?? ride.durationMinutes),
  };
}

function quoteMatchesTrip(quote, ride) {
  const { miles, minutes } = routeDimensions(ride);
  return quote.driverId === ride.driverId && miles === quote.originalMiles && minutes === quote.originalMinutes;
}

function error(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function assertTrip(ride, uid, role) {
  if (!ride) throw error("Ride not found.", 404);
  if (ride[`${role}Id`] !== uid) throw error("Only this ride's rider and assigned driver can handle a stop request.", 403);
}

function assertCanAddStop(ride) {
  if (!["inProgress", "navigatingToDropoff"].includes(ride.status)) throw error("A stop can only be added during an active trip to drop-off.", 409);
  if (ride.stop || ride.addedStop || ride.stopCoordinate || ride.addedStopCoordinate || ride.stopLocation || ride.stopGeoPoint || ride.arrivedAtStopAt) {
    throw error("This ride already has a stop.", 409);
  }
}

function assertNoPendingStop(ride, now) {
  if (ride.stopChange?.status === "pending" && ride.stopChange.expiresAtMs > now) {
    throw error("Your driver is already reviewing a stop request.", 409);
  }
}

function estimate(ride, miles, minutes) {
  return calculateOutcome({
    ...ride, status: "completed", backendDistanceMiles: miles, backendDurationMinutes: minutes,
    rideStartedAt: null, startedAt: null, completedAt: null, arrivedAtPickupAt: null,
    pickupWaitStartedAt: null, pickupPaidWaitStartedAt: null, stopWaitStartedAt: null,
  });
}

async function quoteRideStop({ rideId, uid, payload, db = getFirestore(), directions = getDirections, clock = Date.now }) {
  const name = typeof payload?.name === "string" ? payload.name.trim().slice(0, 240) : "";
  const coordinate = payload?.coordinate;
  const stop = typeof coordinate?.latitude === "number" && typeof coordinate?.longitude === "number"
    ? coordinateFrom(coordinate) : null;
  if (!name || !stop) throw error("Choose a valid stop address.", 400);
  const ref = db.collection("rides").doc(rideId);
  const ride = (await ref.get()).data();
  assertTrip(ride, uid, "rider");
  assertCanAddStop(ride);
  assertNoPendingStop(ride, clock());

  const origin = coordinateFrom(ride.driverLocation);
  const dropoff = coordinateFrom(ride.dropoffCoordinate ?? ride.dropoffGeoPoint);
  const locationTime = ride.driverLocation?.updatedAt?.toMillis?.();
  if (!origin || !dropoff || !locationTime || clock() - locationTime > 90_000) {
    throw error("A recent driver location is needed to price this stop. Try again shortly.", 409);
  }
  if (stop.latitude === dropoff.latitude && stop.longitude === dropoff.longitude) {
    throw error("Choose a stop other than the final drop-off.", 422);
  }
  const [direct, toStop, toDropoff] = (await Promise.all([
    directions({ origin, destination: dropoff }),
    directions({ origin, destination: stop }),
    directions({ origin: stop, destination: dropoff }),
  ])).map(({ route }) => route);
  if (![direct, toStop, toDropoff].every((route) => Number.isFinite(route?.distanceMeters) && Number.isFinite(route?.durationSeconds))) {
    throw error("A route estimate is unavailable for this stop.", 422);
  }
  const addedMeters = Math.max(0, toStop.distanceMeters + toDropoff.distanceMeters - direct.distanceMeters);
  const addedSeconds = Math.max(0, toStop.durationSeconds + toDropoff.durationSeconds - direct.durationSeconds);
  const { miles: originalMiles, minutes: originalMinutes } = routeDimensions(ride);
  if (!Number.isFinite(originalMiles) || !Number.isFinite(originalMinutes) || originalMiles <= 0 || originalMinutes <= 0) {
    throw error("The original trip estimate is unavailable.", 409);
  }
  const revisedMiles = originalMiles + addedMeters / metersPerMile;
  const revisedMinutes = originalMinutes + addedSeconds / 60;
  const original = estimate(ride, originalMiles, originalMinutes);
  const revised = estimate(ride, revisedMiles, revisedMinutes);
  const quote = {
    id: randomUUID(), name, coordinate: stop, addedMeters, addedSeconds,
    riderAdjustmentCents: revised.grossChargeCents - original.grossChargeCents,
    driverAdjustmentCents: revised.driverPayoutCents - original.driverPayoutCents,
    estimatedRiderTotalCents: revised.grossChargeCents,
    estimatedDriverPayoutCents: revised.driverPayoutCents,
    originalMiles, originalMinutes, revisedMiles, revisedMinutes,
    expiresAtMs: clock() + quoteLifetimeMs,
  };
  await ref.collection("stopQuotes").doc(quote.id).create({ ...quote, driverId: ride.driverId });
  return quote;
}

async function requestRideStop({ rideId, uid, quoteId, db = getFirestore(), clock = Date.now }) {
  if (typeof quoteId !== "string" || !/^[\da-f-]{36}$/.test(quoteId)) throw error("A valid stop quote is required.", 400);
  const ref = db.collection("rides").doc(rideId);
  const quoteRef = ref.collection("stopQuotes").doc(quoteId);
  return db.runTransaction(async (tx) => {
    const [rideSnap, quoteSnap] = await Promise.all([tx.get(ref), tx.get(quoteRef)]);
    const ride = rideSnap.data();
    assertTrip(ride, uid, "rider");
    if (ride.stopChange?.id === quoteId) return ride.stopChange;
    assertCanAddStop(ride);
    const now = clock();
    assertNoPendingStop(ride, now);
    const quote = quoteSnap.data();
    if (!quote || quote.consumed || quote.expiresAtMs <= now || !quoteMatchesTrip(quote, ride)) {
      throw error("This stop quote has expired. Get a new estimate.", 409);
    }
    const stopChange = { ...quote, status: "pending", expiresAtMs: now + requestLifetimeMs };
    tx.update(quoteRef, { consumed: true });
    tx.update(ref, { stopChange });
    return stopChange;
  });
}

async function decideRideStop({ rideId, uid, requestId, decision, db = getFirestore(), clock = Date.now }) {
  if (typeof requestId !== "string" || !["accepted", "declined"].includes(decision)) throw error("An accept or decline decision is required.", 400);
  const rideRef = db.collection("rides").doc(rideId);
  const requestRef = db.collection("rideRequests").doc(rideId);
  return db.runTransaction(async (tx) => {
    const [rideSnap, requestSnap] = await Promise.all([tx.get(rideRef), tx.get(requestRef)]);
    const ride = rideSnap.data();
    assertTrip(ride, uid, "driver");
    const offer = ride.stopChange;
    if (offer?.id === requestId && offer.status === decision) return offer;
    assertCanAddStop(ride);
    if (offer?.id !== requestId || offer.status !== "pending" || offer.expiresAtMs <= clock()) {
      throw error("This stop request is no longer available.", 409);
    }
    const now = admin.firestore.Timestamp.fromMillis(clock());
    const stopChange = { ...offer, status: decision, decidedAt: now };
    if (decision === "declined") {
      tx.update(rideRef, { stopChange, updatedAt: now });
      return stopChange;
    }
    if (!quoteMatchesTrip(offer, ride)) throw error("The route estimate changed. Decline this request so the rider can get a new quote.", 409);
    const update = {
      stopChange, stop: offer.name, stopCoordinate: offer.coordinate,
      status: "navigatingToStop", riderRideState: "navigatingToStop",
      riderStatusMessage: "Your driver accepted the added stop.", navigatingToStopAt: now,
      backendRouteProvider: "apple_maps", backendRouteCalculatedAt: now, backendRouteCalculatedBy: "rydr-backend",
      backendDistanceMiles: offer.revisedMiles, backendDistanceMeters: offer.revisedMiles * metersPerMile,
      backendDurationMinutes: offer.revisedMinutes, backendDurationSeconds: offer.revisedMinutes * 60,
      backendRouteLegs: [],
      estimatedRiderTotalCents: offer.estimatedRiderTotalCents,
      estimatedDriverPayoutCents: offer.estimatedDriverPayoutCents,
      displayEstimatedDriverPayoutCents: offer.estimatedDriverPayoutCents,
      updatedAt: now,
    };
    tx.update(rideRef, update);
    if (requestSnap.exists) tx.update(requestRef, update);
    return stopChange;
  });
}

module.exports = { quoteRideStop, requestRideStop, decideRideStop };
