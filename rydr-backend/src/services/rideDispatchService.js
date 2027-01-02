const { filterLiveBetaCandidates, assertLiveBetaAccess } = require("../../firebase/functions/src/services/liveBetaAccessPolicy");
const { premiumRideAllowed } = require("../../firebase/functions/src/services/premiumVehiclePolicy");
const { admin, getFirestore } = require("../config/firebase");
const { tierFor } = require("./rideFinancialService");
const { isApprovedDriver, hasCurrentOnlinePresence } = require("./driverPresenceService");

const OFFER_TTL_SECONDS = 18;
const MAX_CANDIDATE_HINTS = 20;

function error(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function timestampMillis(value) {
  if (!value) return null;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (Number.isFinite(value?._seconds)) return value._seconds * 1000;
  if (Number.isFinite(value?.seconds)) return value.seconds * 1000;
  return null;
}

function normalizedCandidateIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .map((item) => String(item || "").trim())
    .filter((item) => /^[A-Za-z0-9_-]{1,128}$/.test(item)))]
    .slice(0, MAX_CANDIDATE_HINTS);
}

function canonicalRideTypes(profile) {
  const values = profile?.eligibleRideTypes
    ?? profile?.selectedRideTypes
    ?? profile?.rideTypes
    ?? profile?.supportedRideTypes
    ?? [];
  return new Set((Array.isArray(values) ? values : []).map(tierFor));
}

function isEligibleCandidate(profile, rideType) {
  if (!profile || profile.stopRequestsAfterRide === true || !premiumRideAllowed(profile, rideType) || profile.isOnline !== true || profile.standardDispatchEnabled === false) return false;
  const availability = String(profile.availabilityStatus || "available");
  if (!["available", "onCurrentRide"].includes(availability)) return false;
  const types = canonicalRideTypes(profile);
  const disabled = Array.isArray(profile.temporarilyDisabledRideTypes) ? profile.temporarilyDisabledRideTypes : [];
  return (types.size === 0 || types.has(tierFor(rideType)))
    && !disabled.some((value) => tierFor(value) === tierFor(rideType));
}

async function selectNextCandidate({ db, request, attemptedDriverIds }) {
  if (request.favoriteRequest) return null;
  // Match sessions store this pool in ranked backend order. Rematching keeps
  // that order while revalidating current availability before each offer.
  const hintedIds = normalizedCandidateIds(request.dispatchCandidateIds ?? request.dispatchCandidateHints)
    .filter((id) => !attemptedDriverIds.includes(id));
  if (hintedIds.length === 0) return null;

  const refs = hintedIds.map((id) => db.collection("publicDriverProfiles").doc(id));
  const canonicalRefs = hintedIds.map((id) => db.collection("drivers").doc(id));
  const statusRefs = hintedIds.map((id) => db.collection("driver_status").doc(id));
  const [snapshots, canonicalSnapshots, statusSnapshots] = await Promise.all([
    db.getAll(...refs),
    db.getAll(...canonicalRefs),
    db.getAll(...statusRefs)
  ]);
  const compliancePolicy = (await db.collection("platformConfig").doc("driverCompliance").get()).data() ?? {};
  const approvedIds = new Set(canonicalSnapshots
    .filter((snapshot) => snapshot.exists && isApprovedDriver(snapshot.data(), compliancePolicy) && premiumRideAllowed(snapshot.data(), request.rideType))
    .map((snapshot) => snapshot.id));
  const nowMillis = Date.now();
  const onlineIds = new Set(statusSnapshots
    .filter((snapshot) => snapshot.exists && hasCurrentOnlinePresence(snapshot.data(), nowMillis))
    .map((snapshot) => snapshot.id));
  const profilesById = new Map(canonicalSnapshots.filter(snap => snap.exists).map(snap => [snap.id, snap.data()]));
  const candidates = snapshots
    .filter((snapshot) => approvedIds.has(snapshot.id) && onlineIds.has(snapshot.id)
      && snapshot.exists
      && isEligibleCandidate(snapshot.data(), request.rideType))
    .filter(snapshot => {
      if (request.driverRatePerMileCents == null) return true;
      const rates = require("./rideRequestService").configuredRateObject(profilesById.get(snapshot.id), request.rideType);
      return rates && rates.perMileCents === request.driverRatePerMileCents && rates.perMinuteCents === request.driverRatePerMinuteCents
        && rates.minimumFareCents === request.driverMinimumFareCents;
    })
    .map((snapshot) => ({ id: snapshot.id, profile: snapshot.data() }));
  return (await filterLiveBetaCandidates(db, candidates))[0] || null;
}

function offerExpiration(now) {
  return admin.firestore.Timestamp.fromMillis(now.toMillis() + OFFER_TTL_SECONDS * 1000);
}

async function initializeRideDispatch({ rideId, uid, candidateIds, requestId, db = getFirestore() }) {
  if (!requestId || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) throw error("requestId is required", 400);
  const requestRef = db.collection("rideRequests").doc(rideId);
  const signalRef = db.collection("rideRequestSignals").doc(rideId);
  const requestSnap = await requestRef.get();
  if (!requestSnap.exists) throw error("Ride request not found", 404);
  const request = requestSnap.data();
  if (request.riderId !== uid) throw error("Only the rider may initialize dispatch", 403);
  if (typeof request.driverId !== "string" || !request.driverId) throw error("Selected driver is required", 400);

  await assertLiveBetaAccess({db,uid:request.driverId,getUser:id=>admin.auth().getUser(id)});
  const hints = normalizedCandidateIds(request.dispatchCandidateIds);
  if (hints.length === 0) hints.push(request.driverId);
  const [initialCandidateSnap, canonicalCandidateSnap, statusCandidateSnap] = await Promise.all([
    db.collection("publicDriverProfiles").doc(request.driverId).get(),
    db.collection("drivers").doc(request.driverId).get(),
    db.collection("driver_status").doc(request.driverId).get()
  ]);
  const compliancePolicy = (await db.collection("platformConfig").doc("driverCompliance").get()).data() ?? {};
  if (!initialCandidateSnap.exists || !isEligibleCandidate(initialCandidateSnap.data(), request.rideType)
      || !canonicalCandidateSnap.exists || !isApprovedDriver(canonicalCandidateSnap.data(), compliancePolicy) || !premiumRideAllowed(canonicalCandidateSnap.data(), request.rideType)
      || !statusCandidateSnap.exists || !hasCurrentOnlinePresence(statusCandidateSnap.data())) {
    throw error("The selected driver is no longer eligible", 409);
  }

  return db.runTransaction(async (tx) => {
    const current = await tx.get(requestRef);
    if (!current.exists) throw error("Ride request not found", 404);
    const data = current.data();
    if (data.riderId !== uid) throw error("Only the rider may initialize dispatch", 403);
    if (data.lastDispatchRequestId === requestId) {
      return dispatchResult(data, true);
    }
    if (data.dispatchStatus && data.dispatchStatus !== "initializing") {
      return dispatchResult(data, true);
    }
    if (data.status !== "pending") throw error("Ride request is no longer pending", 409);

    const now = admin.firestore.Timestamp.now();
    const eligibility = await require("./queueEligibility").offerEligibility({ db, tx, driverId: data.driverId, request: data });
    if (!eligibility) throw error("Driver is unavailable", 409);
    const expiresAt = offerExpiration(now);
    const update = {
      ...eligibility,
      dispatchStatus: "offered",
      dispatchAttemptNumber: 1,
      dispatchCandidateIds: hints,
      attemptedDriverIds: [],
      offerCreatedAt: now,
      offerExpiresAt: expiresAt,
      lastDispatchRequestId: requestId,
      dispatchUpdatedAt: now,
      lifecycleOwner: "backend",
      updatedAt: now
    };
    tx.set(requestRef, update, { merge: true });
    tx.set(signalRef, {
      driverId: data.driverId,
      status: "pending",
      expiresAt,
      dispatchAttemptNumber: 1,
      updatedAt: now
    }, { merge: true });
    return dispatchResult({ ...data, ...update }, false);
  });
}

function dispatchResult(data, duplicate = false) {
  return {
    status: data.status,
    dispatchStatus: data.dispatchStatus || null,
    driverId: data.driverId || null,
    attemptNumber: Number(data.dispatchAttemptNumber || 0),
    offerExpiresAtMillis: timestampMillis(data.offerExpiresAt),
    attemptedDriverIds: Array.isArray(data.attemptedDriverIds) ? data.attemptedDriverIds : [],
    duplicate
  };
}

async function advanceRideDispatch({ rideId, actorUid, actorRole, reason, requestId, db = getFirestore() }) {
  if (!requestId || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) throw error("requestId is required", 400);
  const requestRef = db.collection("rideRequests").doc(rideId);
  const signalRef = db.collection("rideRequestSignals").doc(rideId);
  const initialSnap = await requestRef.get();
  if (!initialSnap.exists) throw error("Ride request not found", 404);
  const initial = initialSnap.data();
  const priorDrivers = Array.isArray(initial.attemptedDriverIds) ? initial.attemptedDriverIds : [];
  if (initial.lastDispatchRequestId === requestId) {
    const ownsDuplicate = actorRole === "rider"
      ? initial.riderId === actorUid
      : initial.driverId === actorUid || priorDrivers.includes(actorUid);
    if (ownsDuplicate) return dispatchResult(initial, true);
  }
  if (actorRole === "driver" && initial.driverId !== actorUid) throw error("This offer is not assigned to the driver", 403);
  if (actorRole === "rider" && initial.riderId !== actorUid) throw error("This request does not belong to the rider", 403);
  if (initial.status !== "pending") return dispatchResult(initial, false);

  const attemptedDriverIds = [...new Set([
    ...(Array.isArray(initial.attemptedDriverIds) ? initial.attemptedDriverIds : []),
    initial.driverId
  ].filter(Boolean))];

  return db.runTransaction(async (tx) => {
    const currentSnap = await tx.get(requestRef);
    if (!currentSnap.exists) throw error("Ride request not found", 404);
    const current = currentSnap.data();
    if (current.lastDispatchRequestId === requestId) return dispatchResult(current, true);
    if (current.status !== "pending") return dispatchResult(current, false);
    if (current.driverId !== initial.driverId) return dispatchResult(current, true);

    const skipped = [...attemptedDriverIds];
    let nextCandidate, eligibility;
    while ((nextCandidate = await selectNextCandidate({ db, request: current, attemptedDriverIds: skipped }))) {
      eligibility = await require("./queueEligibility").offerEligibility({ db, tx, driverId: nextCandidate.id, request: current });
      if (eligibility) break;
      skipped.push(nextCandidate.id);
    }
    const now = admin.firestore.Timestamp.now();
    const attemptNumber = Number(current.dispatchAttemptNumber || 1);
    const attemptRef = requestRef.collection("dispatchAttempts").doc(String(attemptNumber).padStart(4, "0"));
    tx.set(attemptRef, {
      attemptNumber,
      driverId: current.driverId,
      outcome: reason,
      actorRole,
      actorUid,
      offeredAt: current.offerCreatedAt ?? current.createdAt ?? null,
      expiredAt: reason === "expired" || reason === "missed" ? now : null,
      endedAt: now,
      createdAt: now
    });

    if (!nextCandidate) {
      const terminal = {
        status: "noDriversAvailable",
        dispatchStatus: "noDriversAvailable",
        attemptedDriverIds,
        terminalReason: "candidate_pool_exhausted",
        lastDispatchRequestId: requestId,
        dispatchUpdatedAt: now,
        updatedAt: now
      };
      if (current.scheduledRideId) tx.set(db.collection("scheduledRideRequests").doc(current.scheduledRideId), {
        status: "expired", terminalReason: "candidate_pool_exhausted", updatedAt: now
      }, { merge: true });
      tx.set(db.collection("authorizationReleaseJobs").doc(rideId), { rideId, status: "pending", createdAt: now });
      tx.set(requestRef, terminal, { merge: true });
      tx.set(signalRef, { status: "closed", expiresAt: now, updatedAt: now }, { merge: true });
      return dispatchResult({ ...current, ...terminal }, false);
    }

    const expiresAt = offerExpiration(now);
    const rematch = {
      ...eligibility,
      driverId: nextCandidate.id,
      status: "pending",
      dispatchStatus: "rematching",
      dispatchAttemptNumber: attemptNumber + 1,
      attemptedDriverIds,
      offerCreatedAt: now,
      offerExpiresAt: expiresAt,
      lastDispatchRequestId: requestId,
      dispatchUpdatedAt: now,
      terminalReason: admin.firestore.FieldValue.delete(),
      updatedAt: now
    };
    tx.set(requestRef, rematch, { merge: true });
    tx.set(signalRef, {
      driverId: nextCandidate.id,
      status: "pending",
      expiresAt,
      dispatchAttemptNumber: attemptNumber + 1,
      updatedAt: now
    }, { merge: true });
    return dispatchResult({ ...current, ...rematch }, false);
  });
}

async function refreshRideDispatch({ rideId, uid, requestId, db = getFirestore(), nowMillis = Date.now() }) {
  const requestRef = db.collection("rideRequests").doc(rideId);
  const snapshot = await requestRef.get();
  if (!snapshot.exists) throw error("Ride request not found", 404);
  const request = snapshot.data();
  if (request.riderId !== uid) throw error("This request does not belong to the rider", 403);
  if (request.status !== "pending") return dispatchResult(request, false);
  const expiresAt = timestampMillis(request.offerExpiresAt);
  if (expiresAt === null || expiresAt > nowMillis) return dispatchResult(request, false);
  return advanceRideDispatch({
    rideId,
    actorUid: uid,
    actorRole: "rider",
    reason: "expired",
    requestId,
    db
  });
}

module.exports = {
  OFFER_TTL_SECONDS,
  normalizedCandidateIds,
  isEligibleCandidate,
  initializeRideDispatch,
  advanceRideDispatch,
  refreshRideDispatch,
  dispatchResult
};
