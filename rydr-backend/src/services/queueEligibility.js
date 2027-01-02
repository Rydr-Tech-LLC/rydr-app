const safety = require("./ridePairSafety");
const { getDirections } = require("./appleMapsService");
const { ACTIVE_STATUSES } = require("./driverQueueService");

function point(value) {
  const latitude = value?.latitude ?? value?.lat;
  const longitude = value?.longitude ?? value?.lng;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude)>90 || Math.abs(longitude)>180) return null;
  return { latitude, longitude };
}

async function assignments(db, driverId, tx) {
  const query = db.collection("rides").where("driverId", "==", driverId).where("status", "in", [...ACTIVE_STATUSES]);
  return (await (tx ? tx.get(query) : query.get())).docs;
}

async function leg(provider, origin, destination, time) {
  let timer;
  try {
    const { route } = await Promise.race([
      provider({ origin, destination, departureDate: new Date(time).toISOString() }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Queue route timeout")), 3500); })
    ]);
    if (![route?.durationSeconds, route?.distanceMeters].every(n => Number.isFinite(n) && n >= 0)) return null;
    return { seconds: Math.ceil(route.durationSeconds), miles: route.distanceMeters / 1609.344 };
  } catch { return null; } finally { clearTimeout(timer); }
}

async function queueEstimate(current, pickup, routeProvider = getDirections, now = Date.now(), monitoring = false) {
  if (!["inProgress", "navigatingToDropoff"].includes(current.status)
      || !(current.rideStartedAt || current.startedAt)
      || (current.stopChange?.status === "pending" && current.stopChange.expiresAtMs > now)) return null;
  const location = point(current.driverLocation);
  const drop = point(current.dropoffCoordinate ?? current.dropoffGeoPoint);
  const next = point(pickup);
  const at = current.driverLocation?.updatedAt?.toMillis?.();
  if (!location || !drop || !next || !Number.isFinite(at) || now - at > 90000) return null;
  const remaining = await leg(routeProvider, location, drop, now);
  if (!remaining || (!monitoring && remaining.seconds > 300)) return null;
  const transition = remaining.seconds + 60;
  const onward = await leg(routeProvider, drop, next, now + transition * 1000);
  if (!onward || (!monitoring && (onward.miles > 4 || transition + onward.seconds > 600))) return null;
  return { durationSeconds: transition + onward.seconds, distanceMiles: onward.miles, calculatedAtMillis: now };
}

// Null means ineligible. An idle driver needs no queue estimate.
async function offerEligibility({ db, tx, driverId, request, docs, routeProvider = getDirections }) {
  if (await safety.blocked(db, request.riderId, driverId, tx) || await safety.pendingRating(db, driverId, tx)) return null;
  if (request.favoriteRequest) {
    if (!await require("./favoriteDriverService").canTarget(db,request.riderId,driverId,tx)) return null;
    const status = (await tx.get(db.collection("driver_status").doc(driverId))).data();
    if (!require("./driverPresenceService").hasCurrentOnlinePresence(status)
        || !status.selectedRideTypes?.includes(request.rideType)) return null;
    const origin = point(status.location), pickup = point(request.pickupCoordinate);
    if (!origin || !pickup) return null;
    docs ??= await assignments(db,driverId,tx);
    if (!docs.length) {
      const route = await leg(routeProvider,origin,pickup,Date.now());
      if (!route || route.miles > 10) return null;
    }
  }
  docs ??= await assignments(db, driverId, tx);
  if (!docs.length) return { queueOffer: false, queueEstimate: null };
  if (docs.length !== 1 || docs[0].data().driverQueueStatus === "queued" || request.scheduledRideId) return null;
  const estimate = await queueEstimate(docs[0].data(), request.pickupCoordinate, routeProvider);
  if (!estimate) return null;
  const { driverCanFinishBeforeScheduledPickup } = require("./rideMatchService");
  const safe = await driverCanFinishBeforeScheduledPickup({
    candidate: { id: driverId, queueEstimate: estimate }, db, pickup: point(request.pickupCoordinate),
    dropoff: point(request.dropoffCoordinate), tripDurationSeconds: request.backendDurationSeconds,
    routeProvider, nowMillis: Date.now(), tx
  });
  return safe ? { queueOffer: true, queueEstimate: estimate } : null;
}
module.exports = { assignments, queueEstimate, offerEligibility, leg, point };
