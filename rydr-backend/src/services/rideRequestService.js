const safety = require("./ridePairSafety");
const { assertLiveBetaAccess } = require("../../firebase/functions/src/services/liveBetaAccessPolicy");
const { premiumRideAllowed } = require("../../firebase/functions/src/services/premiumVehiclePolicy");
const { requireExecutiveEnabled } = require("./premiumPlatformService");
const { authorizeRideEstimate } = require("./rideAuthorizationClient");
const crypto = require("node:crypto");
const { admin, getFirestore } = require("../config/firebase");
const { getDirections } = require("./appleMapsService");
const {
  calculateOutcome,
  tierFor,
  TIERS,
  DEFAULT_MINIMUM_FARE_CENTS,
  PRICING_VERSION
} = require("./rideFinancialService");
const {
  OFFER_TTL_SECONDS,
  normalizedCandidateIds,
  isEligibleCandidate
} = require("./rideDispatchService");
const { isApprovedDriver, hasCurrentOnlinePresence } = require("./driverPresenceService");

function error(message, statusCode, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (details) err.details = details;
  return err;
}

function text(value, maximumLength = 240) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized.length > 0 && normalized.length <= maximumLength ? normalized : null;
}

function coordinate(value, fieldName) {
  if (!value || typeof value !== "object") throw error(`${fieldName} is required`, 422);
  const latitude = Number(value.latitude ?? value.lat);
  const longitude = Number(value.longitude ?? value.lng ?? value.lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
      || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw error(`${fieldName} is invalid`, 422);
  }
  return { latitude, longitude };
}

function canonicalRateKey(rideType) {
  return tierFor(rideType);
}

function nonnegativeNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function tierEntry(values, tier, requestedRideType) {
  if (!values || typeof values !== "object") return {};
  return values[tier]
    ?? values[String(requestedRideType || "")]
    ?? values[String(requestedRideType || "").trim()]
    ?? Object.entries(values).find(([key]) => tierFor(key) === tier)?.[1]
    ?? {};
}

function rateObject(profile, rideType) {
  const tier = canonicalRateKey(rideType);
  const config = TIERS[tier];
  const rawRates = profile?.tierRates && typeof profile.tierRates === "object" ? profile.tierRates : {};
  const raw = tierEntry(rawRates, tier, rideType);
  const usesSuggestedPricing = raw.useSuggestedPricing === true;
  const suggested = tierEntry(profile?.resolvedSuggestedRates, tier, rideType);
  const centsOrNull = (value) => {
    const number = nonnegativeNumber(value);
    return number == null ? null : Math.round(number);
  };
  const dollarsToCents = (value) => {
    const number = nonnegativeNumber(value);
    return number == null ? null : Math.round(number * 100);
  };

  const minimumFareCents = usesSuggestedPricing
    ? centsOrNull(suggested.minimumFareCents) ?? DEFAULT_MINIMUM_FARE_CENTS
    : dollarsToCents(raw.minimumFare) ?? DEFAULT_MINIMUM_FARE_CENTS;
  const perMileCents = usesSuggestedPricing
    ? centsOrNull(suggested.perMileCents) ?? config.suggestedMile
    : dollarsToCents(raw.perMile) ?? dollarsToCents(profile?.perMile) ?? config.suggestedMile;
  const perMinuteCents = usesSuggestedPricing
    ? centsOrNull(suggested.perMinuteCents) ?? config.suggestedMinute
    : dollarsToCents(raw.perMinute) ?? dollarsToCents(profile?.perMinute) ?? config.suggestedMinute;

  return { tier, minimumFareCents, perMileCents, perMinuteCents, usesSuggestedPricing };
}

function configuredRateObject(profile, rideType) {
  const tier = canonicalRateKey(rideType);
  const rawRates = profile?.tierRates && typeof profile.tierRates === "object" ? profile.tierRates : {};
  const raw = tierEntry(rawRates, tier, rideType);
  const savedByRateCard = raw.pricingOwner === "rydr_backend" || profile?.rateCardUpdatedAt != null;
  if (!savedByRateCard) return null;
  if (raw.useSuggestedPricing === true) return rateObject(profile, rideType);
  if (nonnegativeNumber(raw.minimumFare) == null
      || nonnegativeNumber(raw.perMile) == null
      || nonnegativeNumber(raw.perMinute) == null) return null;
  return rateObject(profile, rideType);
}

function quoteFingerprint({ riderId, driverId, rideType, pickup, dropoff, stop, route, rates }) {
  const canonical = JSON.stringify({
    riderId,
    driverId,
    rideType: canonicalRateKey(rideType),
    pickup: [pickup.latitude.toFixed(6), pickup.longitude.toFixed(6)],
    dropoff: [dropoff.latitude.toFixed(6), dropoff.longitude.toFixed(6)],
    ...(stop ? { stop: [Number(stop.latitude ?? stop.lat).toFixed(6), Number(stop.longitude ?? stop.lng).toFixed(6)] } : {}),
    distanceMeters: Math.round(route.distanceMeters),
    durationSeconds: Math.round(route.durationSeconds),
    minimumFareCents: rates.minimumFareCents,
    perMileCents: rates.perMileCents,
    perMinuteCents: rates.perMinuteCents,
    pricingVersion: PRICING_VERSION
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function deterministicRideId(riderId, idempotencyKey) {
  return `ride_${crypto.createHash("sha256").update(`${riderId}:${idempotencyKey}`).digest("hex").slice(0, 32)}`;
}

function validIdempotencyKey(value) {
  const normalized = text(value, 128);
  if (!normalized || !/^[A-Za-z0-9_-]{8,128}$/.test(normalized)) {
    throw error("idempotencyKey is required", 400);
  }
  return normalized;
}

async function verifyPaymentReadiness({ authorization, fetchImpl = globalThis.fetch }) {
  const base = require("../../firebase/functions/src/services/workspacePolicy").workspaceServiceURL(process.env.RYDR_STRIPE_BACKEND_URL || "https://rydr-stripe-backend.onrender.com",require("./workspaceContext").currentWorkspace());
  if (!authorization) throw error("Payment authentication is required", 401);
  let response;
  try {
    response = await fetchImpl(`${base}/list-payment-methods`, {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: "{}"
    });
  } catch {
    throw error("Payment readiness could not be verified", 503);
  }
  if (!response.ok) throw error("Payment readiness could not be verified", response.status === 401 ? 401 : 503);
  const payload = await response.json();
  if (!Array.isArray(payload.paymentMethods) || payload.paymentMethods.length === 0) {
    throw error("Add a payment method before requesting a ride", 409);
  }
  return true;
}

async function dispatchAuthorizedRequest({ db, rideId, authorizationProvider, now, routeProvider }) {
  const ref = db.collection("rideRequests").doc(rideId);
  const snap = await ref.get();
  const request = snap.data();
  if (["cancelled", "riderCancelled", "driverCancelled", "adminCancelled", "expired", "noDriversAvailable"].includes(request.status)) throw error("This ride request is no longer active", 409);
  if (!["authorizing", "authorizationFailed"].includes(request.status)) return;
  await authorizationProvider({ rideId });
  const dispatchResult = await db.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    if (!["authorizing", "authorizationFailed"].includes(current.data().status)) return;
    if (request.scheduledRideId) {
      const scheduled = await tx.get(db.collection("scheduledRideRequests").doc(request.scheduledRideId));
      if (!scheduled.exists || ["cancelled", "expired", "completed"].includes(scheduled.data().status)) {
        tx.set(ref, { status: "cancelled", dispatchStatus: "cancelled", updatedAt: admin.firestore.Timestamp.now() }, { merge: true });
        tx.set(db.collection("authorizationReleaseJobs").doc(rideId), { rideId, status: "pending", createdAt: admin.firestore.Timestamp.now() });
        return { cancelled: true };
      }
    }
    const eligibility = await require("./queueEligibility").offerEligibility({ db, tx, driverId: request.driverId, request, routeProvider });
    if (!eligibility || (eligibility.queueOffer && request.matchedFinishingRide !== true)) {
      tx.set(ref, { status: "expired", dispatchStatus: "expired", updatedAt: admin.firestore.Timestamp.now() }, { merge: true });
      tx.set(db.collection("authorizationReleaseJobs").doc(rideId), { rideId, status: "pending", createdAt: admin.firestore.Timestamp.now() });
      return { unavailable: true };
    }
    const offeredAt = admin.firestore.Timestamp.now();
    const expiresAt = admin.firestore.Timestamp.fromMillis(offeredAt.toMillis() + OFFER_TTL_SECONDS * 1000);
    if (request.scheduledRideId) tx.set(db.collection("scheduledRideRequests").doc(request.scheduledRideId), {
      status: "active", activeRideId: rideId, activatedAt: offeredAt, updatedAt: offeredAt
    }, { merge: true });
    tx.set(ref, { ...eligibility, status: "pending", dispatchStatus: "offered", authorizationStatus: "authorized", offerCreatedAt: offeredAt, offerExpiresAt: expiresAt, updatedAt: offeredAt }, { merge: true });
    tx.set(db.collection("rideRequestSignals").doc(rideId), {
      id: rideId, riderId: request.riderId, driverId: request.driverId, rideType: request.rideType,
      status: "pending", source: request.source, pickupCoordinate: request.pickupCoordinate,
      pickupGeoPoint: request.pickupGeoPoint, dispatchAttemptNumber: 1, expiresAt, createdAt: offeredAt, updatedAt: offeredAt
    });
  });
  if (dispatchResult?.unavailable) throw error("Driver availability changed. Please search again.", 409);
  if (dispatchResult?.cancelled) throw error("This scheduled ride was cancelled before dispatch", 409);
}

async function createRideRequest({
  riderId,
  authorization,
  payload,
  db = getFirestore(),
  routeProvider = getDirections,
  paymentVerifier = verifyPaymentReadiness,
  authorizationProvider = authorizeRideEstimate,
  authUserProvider = (uid) => admin.auth().getUser(uid),
  authoritativeRateOverride = null,
  authoritativeRouteOverride = null,
  trustedScheduledActivation = false,
  now = admin.firestore.Timestamp.now()
}) {
  const idempotencyKey = validIdempotencyKey(payload?.idempotencyKey);
  const rideId = deterministicRideId(riderId, idempotencyKey);
  const requestRef = db.collection("rideRequests").doc(rideId);
  const signalRef = db.collection("rideRequestSignals").doc(rideId);
  const idempotencyRef = db.collection("rideRequestIdempotency").doc(`${riderId}_${idempotencyKey}`);

  const existingIdempotency = await idempotencyRef.get();
  if (existingIdempotency.exists) {
    const existing = existingIdempotency.data();
    await dispatchAuthorizedRequest({ db, rideId: existing.rideId, authorizationProvider, now, routeProvider });
    return { rideId: existing.rideId, duplicate: true, quoteFingerprint: existing.quoteFingerprint ?? null };
  }

  const selectedCandidateId = text(payload?.selectedCandidateId, 128);
  const pickupName = text(payload?.pickup);
  const dropoffName = text(payload?.dropoff);
  const rideType = text(payload?.rideType, 80);
  if (!selectedCandidateId || !pickupName || !dropoffName || !rideType) {
    throw error("pickup, dropoff, rideType, and selectedCandidateId are required", 422);
  }
  await requireExecutiveEnabled(db, rideType);
  const pickup = coordinate(payload?.pickupCoordinate, "pickupCoordinate");
  const dropoff = coordinate(payload?.dropoffCoordinate, "dropoffCoordinate");

  let matchSessionRef = null;
  let matchSession = null;
  let sessionCandidate = null;
  if (!trustedScheduledActivation) {
    const matchSessionId = text(payload?.matchSessionId, 128);
    const suppliedFingerprint = text(payload?.quoteFingerprint, 128);
    if (!matchSessionId || !suppliedFingerprint) throw error("matchSessionId and quoteFingerprint are required", 409);
    matchSessionRef = db.collection("rideMatchSessions").doc(matchSessionId);
    const sessionSnap = await matchSessionRef.get();
    if (!sessionSnap.exists) throw error("The driver match session no longer exists", 409);
    matchSession = sessionSnap.data();
    if (matchSession.riderId !== riderId || matchSession.status !== "open") throw error("The driver match session is no longer valid", 409);
    const sessionExpiry = typeof matchSession.expiresAt?.toMillis === "function" ? matchSession.expiresAt.toMillis() : 0;
    if (sessionExpiry <= now.toMillis()) throw error("The driver match session expired. Refresh nearby drivers.", 409);
    if (String(matchSession.rideType).toLowerCase() !== String(rideType).toLowerCase()) throw error("The ride type changed after matching", 409);
    const sameCoordinate = (left, right) => Math.abs(Number(left?.lat) - right.latitude) < 0.000001
      && Math.abs(Number(left?.lng) - right.longitude) < 0.000001;
    if (!sameCoordinate(matchSession.pickupCoordinate, pickup) || !sameCoordinate(matchSession.dropoffCoordinate, dropoff)) {
      throw error("The route changed after matching. Refresh nearby drivers.", 409);
    }
    sessionCandidate = Array.isArray(matchSession.candidates)
      ? matchSession.candidates.find((candidate) => candidate.driverId === selectedCandidateId)
      : null;
    if (!sessionCandidate || sessionCandidate.quoteFingerprint !== suppliedFingerprint) {
      throw error("The selected driver quote is not part of this match session", 409);
    }
  }

  await assertLiveBetaAccess({db,uid:riderId,getUser:authUserProvider});
  await assertLiveBetaAccess({db,uid:selectedCandidateId,getUser:authUserProvider});
  const riderRef = db.collection("riders").doc(riderId);
  const publicDriverRef = db.collection("publicDriverProfiles").doc(selectedCandidateId);
  const canonicalDriverRef = db.collection("drivers").doc(selectedCandidateId);
  const driverStatusRef = db.collection("driver_status").doc(selectedCandidateId);
  const [riderSnap, publicDriverSnap, canonicalDriverSnap, driverStatusSnap] = await Promise.all([
    riderRef.get(),
    publicDriverRef.get(),
    canonicalDriverRef.get(),
    driverStatusRef.get()
  ]);
  if (!riderSnap.exists) throw error("Rider profile not found", 403);
  const rider = riderSnap.data();
  if (["deletion_requested", "removed", "suspended"].includes(String(rider.accountStatus || ""))) {
    throw error("This rider account cannot request rides", 403);
  }
  const compliancePolicy = (await db.collection("platformConfig").doc("driverCompliance").get()).data() ?? {};
  if (!publicDriverSnap.exists || !isEligibleCandidate(publicDriverSnap.data(), rideType)
      || !canonicalDriverSnap.exists || !isApprovedDriver(canonicalDriverSnap.data(), compliancePolicy) || !premiumRideAllowed(canonicalDriverSnap.data(), rideType, now.toMillis())
      || !driverStatusSnap.exists || !hasCurrentOnlinePresence(driverStatusSnap.data(), now.toMillis())) {
    throw error("The selected driver is no longer available", 409);
  }

  await safety.requirePair(db, riderId, selectedCandidateId);
  await paymentVerifier({ riderId, authorization });

  const sessionRoute = matchSession?.backendRoute ?? null;
  const routeResult = authoritativeRouteOverride
    ? { route: authoritativeRouteOverride }
    : sessionRoute
      ? { route: sessionRoute }
    : await routeProvider({ origin: pickup, destination: dropoff, departureDate: new Date().toISOString() });
  const route = routeResult.route;
  if (!route || !Number.isFinite(Number(route.distanceMeters)) || !Number.isFinite(Number(route.durationSeconds))) {
    throw error("A backend route could not be calculated", 422);
  }

  const rates = authoritativeRateOverride ?? configuredRateObject(canonicalDriverSnap.data(), rideType);
  if (!rates) throw error("The selected driver's rate card is incomplete. Refresh nearby drivers.", 409);
  const distanceMiles = Number(route.distanceMeters) / 1609.344;
  const durationMinutes = Number(route.durationSeconds) / 60;
  const estimate = calculateOutcome({
    rideType,
    backendDistanceMiles: distanceMiles,
    backendDurationMinutes: durationMinutes,
    driverMinimumFareCents: rates.minimumFareCents,
    driverRatePerMileCents: rates.perMileCents,
    driverRatePerMinuteCents: rates.perMinuteCents
  });
  const fingerprint = quoteFingerprint({ riderId, driverId: selectedCandidateId, rideType, pickup, dropoff, stop: matchSession?.stopCoordinate, route, rates });
  if (!trustedScheduledActivation && fingerprint !== sessionCandidate.quoteFingerprint) {
    throw error("The selected driver's pricing changed. Refresh nearby drivers.", 409);
  }
  const candidateIds = trustedScheduledActivation
    ? normalizedCandidateIds(
      Array.isArray(payload?.candidateDriverIds) && payload.candidateDriverIds.length > 0
        ? payload.candidateDriverIds
        : [selectedCandidateId]
    )
    : normalizedCandidateIds(matchSession.candidateIds);
  const expiresAt = admin.firestore.Timestamp.fromMillis(now.toMillis() + OFFER_TTL_SECONDS * 1000);
  const authUser = await authUserProvider(riderId);
  const riderName = text(authUser.displayName, 120) || text(rider.displayName, 120) || text(rider.firstName, 120) || "Rydr rider";

  const request = {
    id: rideId,
    riderId,
    riderName,
    riderPhotoURL: authUser.photoURL || rider.profilePhotoURL || "",
    riderVerified: rider.verifiedRider === true || rider.identityVerified === true,
    verifiedRider: rider.verifiedRider === true || rider.identityVerified === true,
    driverId: selectedCandidateId,
    favoriteRequest: matchSession?.favoriteDriverId === selectedCandidateId,
    favoriteOnly: matchSession?.favoriteDriverId === selectedCandidateId && payload.favoriteOnly === true,
    matchMode: matchSession?.matchMode === "quick" ? "quick" : "manual",
    matchedFinishingRide: sessionCandidate?.finishingRide === true,
    ...(matchSession?.stopCoordinate ? { stop: matchSession.stop, stopCoordinate: matchSession.stopCoordinate } : {}),
    pickup: pickupName,
    dropoff: dropoffName,
    pickupCoordinate: { lat: pickup.latitude, lng: pickup.longitude },
    pickupGeoPoint: new admin.firestore.GeoPoint(pickup.latitude, pickup.longitude),
    dropoffCoordinate: { lat: dropoff.latitude, lng: dropoff.longitude },
    dropoffGeoPoint: new admin.firestore.GeoPoint(dropoff.latitude, dropoff.longitude),
    rideType,
    ridePreferences: payload.ridePreferences && typeof payload.ridePreferences === "object" ? payload.ridePreferences : {},
    replacementForRideId: text(payload.replacementForRideId, 128),
    scheduledRideId: trustedScheduledActivation ? text(payload.scheduledRideId, 128) : null,
    rydrBankCode: text(payload.rydrBankCode, 80),
    requestedPaymentMethodId: text(payload.paymentMethodId, 128),
    source: payload.source === "scheduledRydr" ? "scheduledRydr" : "standardRydr",
    authorizationPolicy: "estimate_hold_v1",
    status: "authorizing",
    dispatchStatus: "awaitingAuthorization",
    dispatchAttemptNumber: 1,
    dispatchCandidateIds: candidateIds,
    attemptedDriverIds: [],
    offerCreatedAt: now,
    offerExpiresAt: expiresAt,
    dispatchUpdatedAt: now,
    lifecycleOwner: "backend",
    pricingVersion: PRICING_VERSION,
    quoteFingerprint: fingerprint,
    driverMinimumFareCents: rates.minimumFareCents,
    driverRatePerMileCents: rates.perMileCents,
    driverRatePerMinuteCents: rates.perMinuteCents,
    driverUsesSuggestedPricing: rates.usesSuggestedPricing,
    backendRouteProvider: "apple_maps",
    backendRouteCalculatedAt: now,
    backendRouteCalculatedBy: "rydr-backend",
    backendDistanceMeters: Number(route.distanceMeters),
    backendDistanceMiles: distanceMiles,
    backendDurationSeconds: Number(route.durationSeconds),
    backendDurationMinutes: durationMinutes,
    backendRouteLegs: [{
      index: 0,
      name: route.name ?? null,
      distanceMeters: Number(route.distanceMeters),
      durationSeconds: Number(route.durationSeconds),
      hasTolls: route.hasTolls ?? null,
      transportType: route.transportType || "AUTOMOBILE"
    }],
    estimatedRiderTotalCents: estimate.finalRiderChargeCents,
    estimatedDriverPayoutCents: estimate.driverPayoutCents,
    estimatedPlatformShareCents: estimate.platformShareCents,
    createdAt: now,
    updatedAt: now
  };
  Object.keys(request).forEach((key) => request[key] == null && delete request[key]);

  const transactionResult = await db.runTransaction(async (tx) => {
    const [duplicate, currentMatchSession] = await Promise.all([
      tx.get(idempotencyRef),
      matchSessionRef ? tx.get(matchSessionRef) : Promise.resolve(null)
    ]);
    if (duplicate.exists) {
      const existing = duplicate.data();
      return {
        duplicate: true,
        rideId: existing.rideId,
        quoteFingerprint: existing.quoteFingerprint ?? null
      };
    }
    await safety.requirePair(db, riderId, selectedCandidateId, tx);
    if (request.favoriteRequest && !await require("./favoriteDriverService").canTarget(db,riderId,selectedCandidateId,tx)) {
      throw error("Favorite driver is unavailable.",409);
    }
    if (matchSessionRef && (!currentMatchSession?.exists || currentMatchSession.data().status !== "open")) {
      throw error("The driver match session is no longer valid", 409);
    }
    const scheduledRef = request.scheduledRideId ? db.collection("scheduledRideRequests").doc(request.scheduledRideId) : null;
    if (scheduledRef) {
      const scheduled = await tx.get(scheduledRef);
      if (!scheduled.exists || scheduled.data().riderId !== riderId || ["cancelled", "expired", "completed"].includes(scheduled.data().status)) throw error("This scheduled ride is no longer available", 409);
    }
    const riderLock = await tx.get(riderRef);
    const activeRequests = await tx.get(db.collection("rideRequests").where("riderId", "==", riderId)
      .where("status", "in", ["authorizing", "authorizationFailed", "pending", "accepted", "enRouteToPickup", "navigatingToPickup", "arrived", "arrivedAtPickup", "waitingForRider", "inProgress", "navigatingToStop", "arrivedAtStop", "waitingAtStop", "navigatingToDropoff"]).limit(10));
    const previousId = activeRequests.docs.find(doc => doc.id !== rideId && doc.data().status !== "authorizationFailed")?.id
      || riderLock.data()?.activeRideRequestId;
    if (previousId && previousId !== rideId) {
      const previous = await tx.get(db.collection("rideRequests").doc(previousId));
      if (previous.exists && previous.data().status === "authorizationFailed") {
        tx.set(previous.ref, { status: "cancelled", dispatchStatus: "cancelled", updatedAt: now }, { merge: true });
        tx.set(db.collection("authorizationReleaseJobs").doc(previousId), { rideId: previousId, status: "pending", createdAt: now });
      } else if (previous.exists && !["completed", "driverCancelled", "riderCancelled", "adminCancelled", "cancelled", "noDriversAvailable", "expired"].includes(previous.data().status)) {
        throw error("You already have a ride in progress. Resume or cancel it before booking again.", 409);
      }
    }
    if (scheduledRef) tx.set(scheduledRef, { pendingAuthorizationRideId: rideId }, { merge: true });
    tx.set(riderRef, { activeRideRequestId: rideId }, { merge: true });
    tx.create(requestRef, request);
    tx.create(idempotencyRef, { riderId, rideId, quoteFingerprint: fingerprint, createdAt: now });
    if (matchSessionRef) tx.set(matchSessionRef, { status: "consumed", consumedAt: now, rideId }, { merge: true });
    return { duplicate: false, rideId, quoteFingerprint: fingerprint };
  });

  await dispatchAuthorizedRequest({ db, rideId: transactionResult.rideId, authorizationProvider, now, routeProvider });
  if (transactionResult.duplicate) return transactionResult;

  return {
    rideId,
    duplicate: false,
    quoteFingerprint: fingerprint,
    route: { distanceMiles, durationMinutes },
    estimate: {
      riderTotalCents: estimate.finalRiderChargeCents,
      driverPayoutCents: estimate.driverPayoutCents,
      platformShareCents: estimate.platformShareCents
    }
  };
}

module.exports = {
  dispatchAuthorizedRequest,
  createRideRequest,
  verifyPaymentReadiness,
  deterministicRideId,
  quoteFingerprint,
  rateObject,
  configuredRateObject,
  tierEntry
};
