const safety = require("./ridePairSafety");
const { assignments, queueEstimate } = require("./queueEligibility");
const { filterLiveBetaCandidates } = require("../../firebase/functions/src/services/liveBetaAccessPolicy");
const { requireExecutiveEnabled } = require("./premiumPlatformService");
const { admin, getFirestore } = require("../config/firebase");
const { getDirections } = require("./appleMapsService");
const { findBestDrivers } = require("./driverMatchingService");
const { isApprovedDriver, hasCurrentOnlinePresence } = require("./driverPresenceService");
const { configuredRateObject, quoteFingerprint } = require("./rideRequestService");
const { calculateOutcome, PRICING_VERSION } = require("./rideFinancialService");

const MATCH_SESSION_TTL_MS = 5 * 60 * 1000;
const SCHEDULED_RIDE_PROTECTION_WINDOW_MS = 3 * 60 * 60 * 1000;
const SCHEDULED_RIDE_ARRIVAL_BUFFER_SECONDS = 10 * 60;

function error(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function coordinate(value, name) {
  const latitude = Number(value?.latitude ?? value?.lat);
  const longitude = Number(value?.longitude ?? value?.lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw error(`${name} is required`, 422);
  return { latitude, longitude };
}

function firstName(value) {
  const name = String(value || "").trim();
  return name ? name.split(/\s+/)[0] : "Rydr Driver";
}

function publicDriverProjection(profile, location) {
  const vehicle = profile?.vehicle && typeof profile.vehicle === "object" ? profile.vehicle : {};
  const vehicleSummary = String(profile?.vehicleSummary || profile?.carMakeModel || [
    vehicle.color,
    vehicle.year,
    vehicle.make,
    vehicle.model
  ].filter(Boolean).join(" ") || "Verified Rydr vehicle").trim();
  const rawGender = String(profile?.gender || profile?.driverGender || profile?.genderIdentity || "").toLowerCase();
  return {
    displayName: firstName(profile?.firstName || profile?.legalFirstName || profile?.displayName || profile?.name),
    profilePhotoURL: profile?.profilePhotoURL || profile?.profileImage || null,
    vehicleImageURL: profile?.vehicleImageURL || profile?.carImage || vehicle.imageURL || null,
    vehicleSummary,
    rating: Number.isFinite(Number(profile?.rating ?? profile?.driverRating))
      ? Number(profile.rating ?? profile.driverRating)
      : 5,
    ratingCount: Math.max(0, Number(profile?.ratingCount) || 0),
    completedRideCount: Math.max(0, Number(profile?.completedRideCount ?? profile?.lifetimeRideCount) || 0),
    acceptanceRate: Number.isFinite(Number(profile?.acceptanceRate)) ? Number(profile.acceptanceRate) : null,
    compliments: Array.isArray(profile?.compliments) ? profile.compliments.map(String).slice(0, 12) : [],
    gender: rawGender === "male" ? "Male" : rawGender === "female" ? "Female" : null,
    approximateLocation: { lat: location.latitude, lng: location.longitude }
  };
}

function timestampMillis(value) {
  if (!value) return null;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (Number.isFinite(Number(value))) return Number(value);
  return null;
}

async function scheduledPickupCoordinate({ db, lock }) {
  const direct = lock.pickupCoordinate;
  if (direct && Number.isFinite(Number(direct.lat ?? direct.latitude)) && Number.isFinite(Number(direct.lng ?? direct.longitude))) {
    return coordinate(direct, "scheduledPickupCoordinate");
  }
  const requestId = String(lock.scheduledRideId || "").trim();
  if (!requestId) return null;
  const snapshot = await db.collection("scheduledRideRequests").doc(requestId).get();
  return snapshot.exists ? coordinate(snapshot.data().pickupCoordinate, "scheduledPickupCoordinate") : null;
}

async function driverCanFinishBeforeScheduledPickup({ candidate, db, pickup, dropoff, tripDurationSeconds, routeProvider, nowMillis, tx }) {
  const lockQuery = db.collection("drivers").doc(candidate.id).collection("scheduledRideLocks")
    .where("status", "==", "active").limit(10);
  const locks = await (tx ? tx.get(lockQuery) : lockQuery.get());
  const upcoming = (locks.docs || [])
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .map((lock) => ({ lock, pickupMillis: timestampMillis(lock.scheduledPickupAt) }))
    .filter(({ pickupMillis }) => pickupMillis != null && pickupMillis > nowMillis)
    .sort((left, right) => left.pickupMillis - right.pickupMillis)[0];
  if (!upcoming || upcoming.pickupMillis - nowMillis > SCHEDULED_RIDE_PROTECTION_WINDOW_MS) return true;

  try {
    const protectedPickup = await scheduledPickupCoordinate({ db, lock: upcoming.lock });
    if (!protectedPickup) return false;
    const [toRider, toScheduledPickup] = await Promise.all([
      candidate.queueEstimate ? { route: candidate.queueEstimate } : routeProvider({ origin: candidate.location, destination: pickup, departureDate: new Date(nowMillis).toISOString() }),
      routeProvider({
        origin: dropoff,
        destination: protectedPickup,
        departureDate: new Date(nowMillis + ((candidate.queueEstimate?.durationSeconds || 0) + Number(tripDurationSeconds || 0)) * 1000).toISOString()
      })
    ]);
    const requiredSeconds = Number(toRider.route?.durationSeconds || 0)
      + Number(tripDurationSeconds || 0)
      + Number(toScheduledPickup.route?.durationSeconds || 0)
      + SCHEDULED_RIDE_ARRIVAL_BUFFER_SECONDS;
    return requiredSeconds > 0 && nowMillis + requiredSeconds * 1000 <= upcoming.pickupMillis;
  } catch {
    // Protect the scheduled commitment when an authoritative travel-time check
    // cannot prove the additional ride is safe.
    return false;
  }
}

async function protectScheduledCommitments({ candidates, db, pickup, dropoff, tripDurationSeconds, routeProvider, nowMillis }) {
  const decisions = await Promise.all(candidates.map(async (candidate) => ({
    candidate,
    allowed: await driverCanFinishBeforeScheduledPickup({
      candidate, db, pickup, dropoff, tripDurationSeconds, routeProvider, nowMillis
    })
  })));
  return decisions.filter((decision) => decision.allowed).map((decision) => decision.candidate);
}

async function pickupEstimate({ candidate, pickup, routeProvider, nowMillis, timeoutMillis = 4000 }) {
  let timeout;
  try {
    const result = await Promise.race([
      routeProvider({ origin: candidate.location, destination: pickup, departureDate: new Date(nowMillis).toISOString() }),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("pickup_eta_timeout")), timeoutMillis); })
    ]);
    if (result.route?.durationSeconds == null || result.route.distanceMeters == null) return null;
    const seconds = Number(result.route.durationSeconds), meters = Number(result.route.distanceMeters);
    if (!Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(meters) || meters < 0) return null;
    return { durationSeconds: Math.ceil(seconds), distanceMiles: meters / 1609.344, calculatedAtMillis: nowMillis };
  } catch { return null; } finally { clearTimeout(timeout); } // Unavailable is honest; never substitute trip time or straight-line distance.
}

// Use the existing eligibility ranking to break otherwise identical ties.
function quickMatchCandidate(candidates) {
  const timed = candidates.filter(c => Number.isFinite(c.pickupEstimate?.durationSeconds)
    && c.pickupEstimate.durationSeconds >= 0 && Number.isSafeInteger(c.estimatedRiderTotalCents)
    && c.estimatedRiderTotalCents >= 0);
  const eta = c => c.pickupEstimate.durationSeconds;
  const price = c => c.estimatedRiderTotalCents;
  const cheapest = timed.sort((a, b) => price(a) - price(b) || eta(a) - eta(b))[0];
  if (!cheapest || eta(cheapest) <= 600) return cheapest;
  return timed.sort((a, b) => eta(a) - eta(b) || price(a) - price(b))[0];
}

function closestDrivers(candidates) {
  const seconds = c => c.pickupEstimate?.durationSeconds ?? Infinity;
  const sorted = [...candidates].sort((a, b) => seconds(a) - seconds(b));
  const top = sorted.slice(0, 3);
  const available = sorted.find(c => !c.finishingRide);
  if (available && !top.includes(available)) top[2] = available;
  return top;
}

async function createRideMatchSession({ riderId, payload, db = getFirestore(), routeProvider = getDirections, now = admin.firestore.Timestamp.now() }) {
  const pickup = coordinate(payload?.pickupCoordinate, "pickupCoordinate");
  const dropoff = coordinate(payload?.dropoffCoordinate, "dropoffCoordinate");
  const rideType = typeof payload?.rideType === "string" ? payload.rideType.trim() : "";
  if (!rideType) throw error("rideType is required", 422);
  await requireExecutiveEnabled(db, rideType);
  const stop = payload?.stopCoordinate ? coordinate(payload.stopCoordinate, "stopCoordinate") : null;
  const stopName = stop ? String(payload.stop || "Added stop").trim().slice(0, 240) : null;
  const points = [pickup, stop, dropoff].filter(Boolean);
  const routeLegs = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    routeLegs.push((await routeProvider({ origin: points[index], destination: points[index + 1], departureDate: new Date().toISOString() })).route);
  }
  const route = { ...routeLegs[0], distanceMeters: routeLegs.reduce((sum, leg) => sum + Number(leg.distanceMeters), 0),
    durationSeconds: routeLegs.reduce((sum, leg) => sum + Number(leg.durationSeconds), 0) };
  if (!route || route.distanceMeters <= 0 || route.durationSeconds <= 0) throw error("A route could not be calculated", 422);

  const quick = payload.matchMode === "quick";
  const manual = payload.matchMode === "manual";
  const excluded = new Set(quick && Array.isArray(payload.excludedDriverIds)
    ? payload.excludedDriverIds.filter(id => typeof id === "string") : []);
  const favoriteId = payload.favoriteDriverId ?? null;
  if (favoriteId !== null && (!quick || !await require("./favoriteDriverService").canTarget(db, riderId, favoriteId))) {
    throw error("This favorite is unavailable.", 409);
  }
  const snapshot = favoriteId
    ? { docs: [await db.collection("publicDriverProfiles").doc(favoriteId).get()].filter(doc => doc.exists && doc.data().isOnline) }
    : await db.collection("publicDriverProfiles").where("isOnline", "==", true).limit(200).get();
  const pool = (snapshot.docs ?? []).filter(doc => !excluded.has(doc.id));
  const allowed = new Set(await safety.allowedIds(db, riderId, pool.map(doc => doc.id)));
  const publicSnapshots = pool.filter(doc => allowed.has(doc.id));
  const canonicalSnapshots = publicSnapshots.length > 0
    ? await db.getAll(...publicSnapshots.map((doc) => db.collection("drivers").doc(doc.id)))
    : [];
  const statusSnapshots = publicSnapshots.length > 0
    ? await db.getAll(...publicSnapshots.map((doc) => db.collection("driver_status").doc(doc.id)))
    : [];
  const compliancePolicy = (await db.collection("platformConfig").doc("driverCompliance").get()).data() ?? {};
  const canonicalById = new Map(canonicalSnapshots
    .filter((doc) => doc.exists && isApprovedDriver(doc.data(), compliancePolicy))
    .map((doc) => [doc.id, doc.data()]));
  const statusById = new Map(statusSnapshots
    .filter((doc) => doc.exists && hasCurrentOnlinePresence(doc.data(), now.toMillis()))
    .map((doc) => [doc.id, doc.data()]));
  const riderPreferences = (await db.collection("riders").doc(riderId)
    .collection("ridePreferences").doc("current").get()).data() || {};
  const eligible = await filterLiveBetaCandidates(db, findBestDrivers({
    riderSexPreference: riderPreferences.genderPreference ?? riderPreferences.driverPreference,
    rideType,
    pickupCoordinate: pickup,
    dropoffCoordinate: dropoff,
    routeDistanceMiles: route.distanceMeters / 1609.344,
    candidates: publicSnapshots
      .filter((doc) => canonicalById.has(doc.id) && statusById.has(doc.id))
      .map((doc) => {
        const presence = doc.data();
        const status = statusById.get(doc.id);
        return {
          id: doc.id,
          profile: {
            ...presence,
            ...canonicalById.get(doc.id),
            isOnline: status.isOnline,
            availabilityStatus: status.availabilityStatus,
            approximateLocation: status.location || presence.approximateLocation,
            eligibleRideTypes: status.selectedRideTypes || presence.eligibleRideTypes
          }
        };
      }),
    reserveAvailable: manual || (quick && payload.preferAvailable === true),
    requireOnline: true
  }));
  if (eligible.length === 0) throw error("No nearby drivers are available", 409);

  const screened = (await Promise.all(eligible.map(async candidate => {
    if (candidate.profile.stopRequestsAfterRide || await safety.pendingRating(db, candidate.id)) return null;
    const docs = await assignments(db, candidate.id);
    if (!docs.length) return candidate;
    if (docs.length !== 1 || docs[0].data().driverQueueStatus === "queued") return null;
    const estimate = await queueEstimate(docs[0].data(), pickup, routeProvider, now.toMillis());
    return estimate ? { ...candidate, queueEstimate: estimate } : null;
  }))).filter(Boolean);

  if (!screened.length) throw error("No nearby drivers are available", 409);
  const onTimeEligible = await protectScheduledCommitments({
    candidates: screened,
    db,
    pickup,
    dropoff,
    tripDurationSeconds: route.durationSeconds,
    routeProvider,
    nowMillis: now.toMillis()
  });
  if (onTimeEligible.length === 0) throw error("No nearby drivers can complete this ride without risking a scheduled pickup", 409);

  let candidates = (await Promise.all(onTimeEligible.map(async (candidate, index) => {
    const rates = configuredRateObject(candidate.profile, rideType);
    if (!rates) return null;
    const outcome = calculateOutcome({
      rideType,
      backendDistanceMiles: route.distanceMeters / 1609.344,
      backendDurationMinutes: route.durationSeconds / 60,
      driverMinimumFareCents: rates.minimumFareCents,
      driverRatePerMileCents: rates.perMileCents,
      driverRatePerMinuteCents: rates.perMinuteCents
    });
    const estimate = candidate.queueEstimate ?? (quick || manual || index < 3 ? await pickupEstimate({ candidate, pickup, routeProvider, nowMillis: now.toMillis() }) : null);
    if (favoriteId && (!estimate || estimate.distanceMiles > 10 || !(statusById.get(candidate.id)?.selectedRideTypes || []).includes(rideType))) return null;
    return {
      driverId: candidate.id,
      matchScore: candidate.matchScore,
      matchReasons: candidate.matchReasons,
      preferenceMatch: candidate.preferenceMatch,
      finishingRide: Boolean(candidate.queueEstimate),
      pickupEstimate: favoriteId ? {durationSeconds: estimate.durationSeconds, calculatedAtMillis: estimate.calculatedAtMillis} : estimate,
      driver: publicDriverProjection(candidate.profile, candidate.queueEstimate || favoriteId ? pickup : candidate.location),
      quoteFingerprint: quoteFingerprint({ riderId, driverId: candidate.id, rideType, pickup, dropoff, stop, route, rates }),
      rates,
      estimatedRiderTotalCents: outcome.finalRiderChargeCents,
      estimatedDriverPayoutCents: outcome.driverPayoutCents
    };
  }))).filter(Boolean);
  if (candidates.length === 0) throw error("No nearby drivers with a current rate card are available", 409);
  if (quick) {
    const immediate = candidates.filter(c => !c.finishingRide);
    const chosen = (payload.preferAvailable === true && quickMatchCandidate(immediate)) || quickMatchCandidate(candidates);
    if (!chosen) throw error("Pickup times are unavailable. Try again or choose your driver.", 409);
    // Never dispatch another price under the original driver's authorization.
    candidates = [chosen];
  } else if (manual) {
    candidates = closestDrivers(candidates);
  }
  const matchMode = quick ? "quick" : "manual";
  const sessionRef = db.collection("rideMatchSessions").doc();
  const expiresAt = admin.firestore.Timestamp.fromMillis(now.toMillis() + MATCH_SESSION_TTL_MS);
  await sessionRef.create({
    matchMode,
    favoriteDriverId: favoriteId,
    riderId,
    rideType,
    stop: stopName,
    stopCoordinate: stop ? { lat: stop.latitude, lng: stop.longitude } : null,
    pickupCoordinate: { lat: pickup.latitude, lng: pickup.longitude },
    dropoffCoordinate: { lat: dropoff.latitude, lng: dropoff.longitude },
    backendRoute: {
      name: route.name ?? null,
      distanceMeters: Number(route.distanceMeters),
      durationSeconds: Number(route.durationSeconds),
      hasTolls: route.hasTolls ?? null,
      transportType: route.transportType || "AUTOMOBILE"
    },
    candidateIds: candidates.map((candidate) => candidate.driverId),
    candidates,
    riderPreferences: payload.riderPreferences && typeof payload.riderPreferences === "object" ? payload.riderPreferences : {},
    pricingVersion: PRICING_VERSION,
    status: "open",
    createdAt: now,
    expiresAt
  });
  return {
    matchMode,
    matchSessionId: sessionRef.id,
    expiresAtMillis: expiresAt.toMillis(),
    route: { distanceMiles: route.distanceMeters / 1609.344, durationMinutes: route.durationSeconds / 60 },
    candidates
  };
}

module.exports = {
  quickMatchCandidate,
  closestDrivers,
  createRideMatchSession,
  pickupEstimate,
  MATCH_SESSION_TTL_MS,
  SCHEDULED_RIDE_PROTECTION_WINDOW_MS,
  SCHEDULED_RIDE_ARRIVAL_BUFFER_SECONDS,
  publicDriverProjection,
  driverCanFinishBeforeScheduledPickup
};
