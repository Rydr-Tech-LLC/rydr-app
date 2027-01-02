const safety = require("./ridePairSafety");
const { evaluateDriverCompliance } = require("../../firebase/functions/src/services/driverCompliancePolicy");
const { premiumRideAllowed } = require("../../firebase/functions/src/services/premiumVehiclePolicy");
const { admin, getFirestore } = require("../config/firebase");
const {
  calculateOutcome,
  applyFullRideCredit,
  PRICING_VERSION,
  DEFAULT_MINIMUM_FARE_CENTS,
  TIERS,
  tierFor
} = require("./rideFinancialService");
const { calculateAndStoreRideRouteEstimate } = require("./rideRouteService");
const { advanceRideDispatch } = require("./rideDispatchService");
const {
  demandSnapshotForSignals,
  driverCoordinate,
  suggestedRatesFor
} = require("./driverDemandService");
const { isApprovedDriver, hasCurrentOnlinePresence } = require("./driverPresenceService");
const { promoteNextQueuedRide, ACTIVE_STATUSES } = require("./driverQueueService");

const ACTIONS = {
  driver_accept: { from: ["pending"], status: "accepted", fields: ["acceptedAt"], message: "Your driver is on the way." },
  driver_decline: { from: ["pending"], status: "declined", fields: ["declinedAt"], message: "Ride declined.", requestOnly: true },
  driver_miss: { from: ["pending"], status: "missed", fields: ["missedAt"], message: "Ride request expired.", requestOnly: true },
  promote_queue: { from: ["accepted"], status: "accepted", fields: ["activeAt", "queuedRideStartedAt"], message: "Your driver is on the way." },
  start_navigation: { from: ["accepted"], status: "enRouteToPickup", fields: ["navigationStartedAt", "enRouteToPickupAt"], message: "Your driver is on the way." },
  arrive_pickup: { from: ["accepted", "enRouteToPickup", "navigatingToPickup"], status: "arrivedAtPickup", fields: ["arrivedAtPickupAt", "pickupWaitStartedAt"], message: "Your driver has arrived at pickup." },
  start_paid_wait: { from: ["arrivedAtPickup"], status: "arrivedAtPickup", fields: ["pickupPaidWaitStartedAt"], message: "Paid wait time is active." },
  start_ride: { from: ["arrivedAtPickup"], status: "inProgress", fields: ["rideStartedAt", "startedAt", "navigatingToDropoffAt"], message: "Your ride is headed to drop-off." },
  arrive_stop: { from: ["inProgress", "navigatingToStop"], status: "arrivedAtStop", fields: ["arrivedAtStopAt", "stopWaitStartedAt"], message: "Your driver is waiting at the added stop." },
  leave_stop: { from: ["arrivedAtStop"], status: "inProgress", fields: ["headedToDropoffAt", "navigatingToDropoffAt"], message: "Your ride is headed to drop-off." },
  complete: { from: ["inProgress", "navigatingToDropoff"], status: "completed", fields: ["completedAt"], message: "Your ride is complete.", finalizes: true },
  driver_cancel: { from: ["accepted", "enRouteToPickup", "navigatingToPickup", "arrived", "arrivedAtPickup", "waitingForRider", "inProgress", "navigatingToStop", "arrivedAtStop", "waitingAtStop", "navigatingToDropoff"], status: "driverCancelled", fields: ["cancelledAt"], message: "Your driver cancelled this ride.", finalizes: true },
  rider_cancel: { from: ["authorizing", "authorizationFailed", "pending", "accepted", "enRouteToPickup", "navigatingToPickup", "arrived", "arrivedAtPickup", "waitingForRider", "inProgress", "navigatingToStop", "arrivedAtStop", "waitingAtStop", "navigatingToDropoff"], status: "riderCancelled", fields: ["cancelledAt"], message: "Ride cancelled.", finalizes: true },
  admin_cancel: { from: ["pending", "accepted", "enRouteToPickup", "navigatingToPickup", "arrivedAtPickup", "inProgress", "navigatingToStop", "arrivedAtStop", "navigatingToDropoff"], status: "adminCancelled", fields: ["cancelledAt", "adminCancelledAt"], message: "Support cancelled this ride.", finalizes: true }
};

function error(message, statusCode) { const err = new Error(message); err.statusCode = statusCode; return err; }

function serverRateFields(driver, rideType, demandLevel = "low") {
  const rates = driver?.tierRates || {};
  const key = Object.keys(rates).find((candidate) => {
    const a = candidate.toLowerCase(); const b = String(rideType || "").toLowerCase();
    return a === b || (b.includes("eco") && a.includes("eco")) || (b.includes("xl") && a.includes("xl")) || (b.includes("executive") && a.includes("executive")) || ((b.includes("prestine") || b.includes("pristine")) && (a.includes("prestine") || a.includes("pristine"))) || (!b.match(/eco|xl|executive|prestine|pristine/) && a.includes("go"));
  });
  const rate = (key && rates[key]) || {};
  const perMile = Number(rate.perMile ?? driver?.perMile);
  const perMinute = Number(rate.perMinute ?? driver?.perMinute);
  const minimumFare = Number(rate.minimumFare);
  const tier = TIERS[tierFor(rideType)];
  const usesSuggestedPricing = rate.useSuggestedPricing === true;
  const suggested = suggestedRatesFor(rideType, demandLevel);
  return {
    driverMinimumFareCents: usesSuggestedPricing
      ? suggested.minimumFareCents
      : Number.isFinite(minimumFare) && minimumFare >= 0
      ? Math.round(minimumFare * 100)
      : DEFAULT_MINIMUM_FARE_CENTS,
    driverRatePerMileCents: usesSuggestedPricing
      ? suggested.perMileCents
      : Number.isFinite(perMile) && perMile >= 0
      ? Math.round(perMile * 100)
      : tier.suggestedMile,
    driverRatePerMinuteCents: usesSuggestedPricing
      ? suggested.perMinuteCents
      : Number.isFinite(perMinute) && perMinute >= 0
      ? Math.round(perMinute * 100)
      : tier.suggestedMinute,
    driverUsesSuggestedPricing: usesSuggestedPricing,
    acceptedDemandLevel: usesSuggestedPricing ? suggested.demandLevel : null,
    acceptedPricingVersion: PRICING_VERSION
  };
}

function timestampMillis(value) {
  if (!value) return null;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (Number.isFinite(value?._seconds)) return value._seconds * 1000;
  if (Number.isFinite(value?.seconds)) return value.seconds * 1000;
  return null;
}

function telemetryCoordinate(data) {
  const lat = Number(data?.lat);
  const lng = Number(data?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

function distanceMiles(a, b) {
  const radiusMiles = 3958.7613;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const aLat = (a.lat * Math.PI) / 180;
  const bLat = (b.lat * Math.PI) / 180;
  const haversine = Math.sin(dLat / 2) ** 2 + Math.cos(aLat) * Math.cos(bLat) * Math.sin(dLng / 2) ** 2;
  return radiusMiles * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

async function actualTripDistanceMiles(db, rideId) {
  const snapshot = await db.collection("rides").doc(rideId).collection("telemetry").orderBy("recordedAt", "asc").get();
  const points = snapshot.docs
    .map((doc) => doc.data())
    .filter((data) => ["inProgress", "navigatingToStop", "arrivedAtStop", "navigatingToDropoff"].includes(data.status))
    .map((data) => ({ coordinate: telemetryCoordinate(data), at: timestampMillis(data.recordedAt) }))
    .filter((point) => point.coordinate && point.at !== null);
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    const segment = distanceMiles(points[index - 1].coordinate, points[index].coordinate);
    // Ignore impossible GPS jumps while retaining ordinary highway travel.
    if (segment <= 5) total += segment;
  }
  return points.length >= 2 ? total : null;
}

async function closeScheduledRideListings(db, scheduledRideId, now, status) {
  if (!scheduledRideId) return;
  const requestRef = db.collection("scheduledRideRequests").doc(scheduledRideId);
  const [opportunities, offers] = await Promise.all([
    requestRef.collection("opportunities").where("status", "==", "available").get(),
    requestRef.collection("offers").where("status", "==", "available").get()
  ]);
  if (opportunities.empty && offers.empty) return;
  const batch = db.batch();
  opportunities.docs.forEach((doc) => batch.set(doc.ref, { status, updatedAt: now }, { merge: true }));
  offers.docs.forEach((doc) => batch.set(doc.ref, { status, updatedAt: now }, { merge: true }));
  await batch.commit();
}

function rydrBankRewardGroup(rideType) {
  const key = String(rideType || "").toLowerCase();
  if (key.includes("xl")) return "xl";
  if (key.includes("prestine") || key.includes("pristine")) return "prestine";
  if (key.includes("executive")) return "executive";
  return "go_eco";
}

async function transitionRide({ rideId, action, uid, reason, requestId, queued = false, actorRole = null, routeProvider, queueRelease = false, pairRelease = false, ratingHandoff = false }) {
  const policy = ACTIONS[action];
  if (!policy) throw error("Unsupported ride action", 400);
  const isAdminAction = actorRole === "admin" && action === "admin_cancel";
  if (action === "admin_cancel" && !isAdminAction) throw error("Admin ride action is not allowed", 403);
  if (isAdminAction && (!uid || !/^[A-Za-z0-9:_-]{1,128}$/.test(uid))) throw error("A valid admin uid is required", 400);
  if (!requestId || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) throw error("requestId is required", 400);
  if (action === "driver_decline" || action === "driver_miss") {
    return advanceRideDispatch({
      rideId,
      actorUid: uid,
      actorRole: "driver",
      reason: action === "driver_miss" ? "missed" : "declined",
      requestId
    });
  }
  const db = getFirestore();
  const rideRef = db.collection("rides").doc(rideId);
  const requestRef = db.collection("rideRequests").doc(rideId);
  const signalRef = db.collection("rideRequestSignals").doc(rideId);
  const outcomeRef = rideRef.collection("financial").doc("outcome");

  if (action === "promote_queue") {
    const promotion = await promoteNextQueuedRide({ driverId: uid, expectedRideId: rideId, requestId, db });
    if (!promotion.promoted) throw error("No queued ride is available", 409);
    return { status: promotion.status, outcome: null, duplicate: promotion.duplicate === true };
  }

  let backendActualDistanceMiles = null;
  if (policy.finalizes && action.endsWith("cancel")) {
    try {
      backendActualDistanceMiles = await actualTripDistanceMiles(db, rideId);
    } catch (telemetryError) {
      if (process.env.NODE_ENV !== "test") {
        console.warn("Unable to reduce trip telemetry for cancellation", { rideId, message: telemetryError.message });
      }
    }
  }

  if (policy.finalizes) {
    try {
      await calculateAndStoreRideRouteEstimate({ rideId, uid, trustedInternal: isAdminAction });
    } catch (routeError) {
      if (process.env.NODE_ENV !== "test") {
        console.warn("Unable to refresh the backend route before ride finalization", {
          rideId,
          action,
          message: routeError.message
        });
      }
    }
  }

  const result = await db.runTransaction(async (tx) => {
    const [rideSnap, requestSnap, outcomeSnap] = await Promise.all([tx.get(rideRef), tx.get(requestRef), tx.get(outcomeRef)]);
    if (!rideSnap.exists && !requestSnap.exists) throw error("Ride not found", 404);
    const ride = rideSnap.exists ? rideSnap.data() : requestSnap.data();
    if (pairRelease && (!isAdminAction || ride.rideStartedAt || ride.startedAt
        || !["accepted", "enRouteToPickup", "navigatingToPickup", "arrivedAtPickup"].includes(ride.status)
        || !(await safety.blocked(db, ride.riderId, ride.driverId, tx)))) {
      throw error("Assignment changed", 409);
    }
    if (queueRelease && (!isAdminAction || ride.driverQueueStatus !== "queued" || ride.status !== "accepted")) {
      throw error("Queue assignment changed", 409);
    }
    const isRiderAction = action === "rider_cancel";
    const assignedDriverId = ride.driverId || ride.targetDriverId || ride.requestedDriverId;
    if (!isAdminAction && (isRiderAction ? ride.riderId : assignedDriverId) !== uid) throw error("Ride action is not allowed for this user", 403);
    if (ride.lastLifecycleRequestId === requestId) return {
      status: ride.status,
      outcome: outcomeSnap.exists ? outcomeSnap.data() : null,
      duplicate: true,
      scheduledRideId: policy.finalizes ? ride.scheduledRideId ?? null : null
    };
    if (!policy.from.includes(ride.status)) throw error(`Cannot ${action} from ${ride.status}`, 409);
    if (action === "driver_accept") {
      if (ride.authorizationPolicy === "estimate_hold_v1" && ride.authorizationStatus !== "authorized") throw error("Card authorization is required before acceptance", 409);
      if (!["offered", "rematching"].includes(ride.dispatchStatus)) throw error("Ride offer is not active", 409);
      const offerExpiresAt = timestampMillis(ride.offerExpiresAt);
      if (offerExpiresAt === null || offerExpiresAt <= Date.now()) throw error("Ride offer expired", 409);
    }
    if (action === "promote_queue" && ride.driverQueueStatus !== "queued") throw error("Ride is not queued", 409);
    if (!["driver_accept", "promote_queue", "driver_cancel", "rider_cancel", "admin_cancel"].includes(action) && ride.driverQueueStatus === "queued") {
      throw error("Queued ride must be promoted before navigation starts", 409);
    }

    if (["start_navigation", "arrive_pickup", "start_paid_wait", "start_ride"].includes(action)) {
      await safety.requirePair(db, ride.riderId, assignedDriverId, tx);
    }
    const driverSnap = ride.driverId ? await tx.get(db.collection("drivers").doc(ride.driverId)) : null;
    if (["driver_accept", "promote_queue", "start_navigation"].includes(action) && !premiumRideAllowed(driverSnap?.data() ?? {}, ride.rideType)) throw error("Premium vehicle verification is missing or expired", 409);
    if (["driver_accept", "promote_queue", "start_navigation"].includes(action)) {
      const compliancePolicy = (await tx.get(db.collection("platformConfig").doc("driverCompliance"))).data() ?? {};
      if (!evaluateDriverCompliance(driverSnap?.data() ?? {}, compliancePolicy).drivingAllowed || driverSnap?.data()?.documentComplianceHold === true || driverSnap?.data()?.backgroundCheckHold === true) throw error("Current documents and required screening are needed before driving", 409);
    }
    const affectedQueue = action.endsWith("cancel") && ride.driverQueueStatus !== "queued" && ride.rideStartedAt && assignedDriverId
      ? (await require("./queueEligibility").assignments(db, assignedDriverId, tx)).find(doc => doc.data().driverQueueStatus === "queued")
      : null;
    let queueFields = {};
    let driverAssignments = null;
    if (action === "driver_accept") {
      const presence = await tx.get(db.collection("driver_status").doc(uid));
      if (!driverSnap?.exists || !isApprovedDriver(driverSnap.data()) || driverSnap.data().stopRequestsAfterRide === true
          || !presence.exists || !hasCurrentOnlinePresence(presence.data())) throw error("Driver is not accepting requests", 409);
      driverAssignments = await tx.get(db.collection("rides").where("driverId", "==", uid).where("status", "in", [...ACTIVE_STATUSES]));
      const otherRides = driverAssignments.docs.filter((doc) => doc.id !== rideId);
      const current = otherRides.find((doc) => doc.data().driverQueueStatus !== "queued");
      if (otherRides.some((doc) => doc.data().driverQueueStatus === "queued")) throw error("Driver already has a queued ride", 409);
      queued = Boolean(current);
      queueFields = await require("./queueEligibility").offerEligibility({ db, tx, driverId: uid, request: ride, docs: otherRides, routeProvider });
      if (!queueFields || (queued && !ride.queueOffer)) throw error("Driver is not eligible for a queued pickup", 409);
    }
    if (action === "start_paid_wait") {
      const arrivedAt = timestampMillis(ride.pickupWaitStartedAt ?? ride.arrivedAtPickupAt);
      if (!arrivedAt || Date.now() < arrivedAt + 180000) throw error("Complimentary pickup waiting has not ended", 409);
    }
    if (["arrive_pickup", "arrive_stop", "start_ride", "complete"].includes(action)) {
      const location = ride.driverLocation;
      const at = timestampMillis(location?.updatedAt);
      const point = ["arrive_pickup", "start_ride"].includes(action) ? (ride.pickupCoordinate ?? ride.pickupGeoPoint)
        : action === "arrive_stop" ? (ride.stopCoordinate ?? ride.stopGeoPoint) : (ride.dropoffCoordinate ?? ride.dropoffGeoPoint);
      const coordinate = point && { lat: Number(point.lat ?? point.latitude), lng: Number(point.lng ?? point.longitude) };
      if (!location || !Number.isFinite(Number(location.lat)) || !Number.isFinite(Number(location.lng)) || !at || Date.now() - at > 90000 || !coordinate || !Number.isFinite(coordinate.lat) || !Number.isFinite(coordinate.lng)
          || distanceMiles(location, coordinate) > 250 / 1609.344) throw error("A recent driver location near this stop is required", 409);
    }

    let bookingCreditSourceRef = null;
    let bookingFeeCreditCents = 0;
    const replacementForRideId = typeof ride.replacementForRideId === "string" ? ride.replacementForRideId.trim() : "";
    if (policy.finalizes && replacementForRideId && replacementForRideId !== rideId) {
      bookingCreditSourceRef = db.collection("rides").doc(replacementForRideId);
      const sourceSnap = await tx.get(bookingCreditSourceRef);
      const source = sourceSnap.exists ? sourceSnap.data() : null;
      const validSource = source
        && source.riderId === ride.riderId
        && source.status === "riderCancelled"
        && String(source.cancellationReason || "").includes("find another driver")
        && !source.replacementBookingFeeCreditUsedByRideId;
      if (validSource) {
        bookingFeeCreditCents = Math.max(
          0,
          Number(source.bookingFeeBeforeCreditCents ?? source.bookingFeeCents) || 0
        );
      }
      else bookingCreditSourceRef = null;
    }
    let rydrBankCredit = null;
    const rydrBankCode = typeof ride.rydrBankCode === "string" ? ride.rydrBankCode.trim() : "";
    if (action === "complete" && !outcomeSnap.exists && rydrBankCode) {
      if (!/^RB-[A-Z0-9-]{4,32}$/i.test(rydrBankCode)) throw error("RydrBank code is invalid", 409);
      const indexRef = db.collection("codes_index").doc(rydrBankCode);
      const indexSnap = await tx.get(indexRef);
      if (!indexSnap.exists || indexSnap.data().currentOwnerUid !== ride.riderId) throw error("RydrBank code is not owned by this rider", 409);
      const codePath = indexSnap.data().codeDocPath;
      if (typeof codePath !== "string" || !codePath) throw error("RydrBank code record is invalid", 409);
      const codeRef = db.doc(codePath);
      const codeSnap = await tx.get(codeRef);
      const codeData = codeSnap.exists ? codeSnap.data() : null;
      if (!codeData || !["active", "reserved"].includes(codeData.status)) throw error("RydrBank code is no longer available", 409);
      const distanceMiles = Number(ride.backendDistanceMiles ?? ride.estimatedDistanceMiles ?? ride.distanceMiles);
      if (Number.isFinite(distanceMiles) && distanceMiles > Number(codeData.maxMiles || 15)) throw error("Ride exceeds the RydrBank mileage limit", 409);
      if ((codeData.rewardGroup || "go_eco") !== rydrBankRewardGroup(ride.rideType)) throw error("RydrBank code does not match this ride type", 409);
      rydrBankCredit = { code: rydrBankCode, codeRef, ownerUid: ride.riderId };
    }

    let acceptanceDemandLevel = "low";
    const acceptanceRateFields = action === "driver_accept"
      ? serverRateFields(driverSnap?.data(), ride.rideType)
      : null;
    if (acceptanceRateFields?.driverUsesSuggestedPricing) {
      const center = driverCoordinate(driverSnap?.data());
      if (center) {
        const signalSnapshot = await tx.get(
          db.collection("rideRequestSignals")
            .where("status", "==", "pending")
            .limit(200)
        );
        const demand = demandSnapshotForSignals({
          signals: signalSnapshot.docs,
          center,
          rideTypes: [ride.rideType]
        });
        acceptanceDemandLevel = demand.byRideType[tierFor(ride.rideType)]?.level ?? "low";
      }
    }

    const noShow = action === "driver_cancel" && String(reason || "").toLowerCase() === "rider no-show";
    if (noShow) {
      const arrived = timestampMillis(ride.arrivedAtPickupAt);
      if (timestampMillis(ride.rideStartedAt ?? ride.startedAt) || !arrived || Date.now() - arrived < 300000) throw error("No-show cancellation requires five minutes at pickup before the ride starts", 409);
      const location = ride.driverLocation;
      const pickup = ride.pickupCoordinate;
      if (!location || !pickup || !timestampMillis(location.updatedAt) || Date.now() - timestampMillis(location.updatedAt) > 90000
          || !Number.isFinite(location.lat) || !Number.isFinite(location.lng) || distanceMiles(location, pickup) > 250 / 1609.344) throw error("Remain near pickup to mark a rider no-show", 409);
      const contact = await tx.get(db.collection("rideChats").doc(rideId).collection("messages").where("senderId", "==", uid).limit(1));
      if (contact.empty) throw error("Message the rider before marking a no-show", 409);
    }
    const now = admin.firestore.Timestamp.now();
    const hasStop = Boolean(ride.stop || ride.addedStop || ride.stopCoordinate || ride.stopGeoPoint);
    const resolvedStatus = action === "start_ride" && hasStop ? "navigatingToStop" : policy.status;
    const update = { status: resolvedStatus, riderRideState: resolvedStatus, riderStatusMessage: action === "start_ride" && hasStop ? "Your ride is headed to the added stop." : policy.message, updatedAt: now, lastLifecycleRequestId: requestId, lifecycleOwner: "backend" };
    for (const field of policy.fields) update[field] = now;
    if (action === "arrive_pickup") {
      update.pickupComplimentaryWaitSeconds = 180;
      update.pickupPaidWaitStartedAt = admin.firestore.Timestamp.fromMillis(now.toMillis() + 180000);
    }
    if (action === "start_ride" && hasStop) {
      delete update.navigatingToDropoffAt;
      update.navigatingToStopAt = now;
    }
    if (action === "start_paid_wait") {
      update.pickupComplimentaryWaitSeconds = 180;
      update.pickupPaidWaitStartedAt = ride.pickupPaidWaitStartedAt || admin.firestore.Timestamp.fromMillis(timestampMillis(ride.pickupWaitStartedAt ?? ride.arrivedAtPickupAt) + 180000);
    }
    if (action === "arrive_stop") update.stopWaitStartedAt = ride.stopWaitStartedAt || now;
    if (action === "leave_stop") update.stopWaitEndedAt = now;
    if (policy.finalizes && ride.stopChange?.status === "pending") {
      update.stopChange = { ...ride.stopChange, status: "expired", decidedAt: now };
    }
    if (action === "promote_queue") update.driverQueueStatus = "active";
    if (affectedQueue) tx.set(affectedQueue.ref, { queueRequiresRecheck: true, queueEstimate: null }, { merge: true });
    if (queueRelease || pairRelease) Object.assign(update, { queueReleased: true, riderStatusMessage: "This match is no longer available." });
    if (action.endsWith("cancel")) Object.assign(update, {
      driverQueueStatus: "cancelled",
      dispatchStatus: "cancelled",
      cancelledBy: uid,
      cancelledByRole: isAdminAction ? "admin" : isRiderAction ? "rider" : "driver",
      cancellationReason: String(reason || "Other").slice(0, 500),
      ...(noShow ? { cancellationPolicy: "rider_no_show" } : {}),
      ...(isAdminAction ? { adminCancelledBy: uid } : {})
    });
    if (action === "driver_accept") {
      const attemptNumber = Number(ride.dispatchAttemptNumber || 1);
      const attemptRef = requestRef.collection("dispatchAttempts").doc(String(attemptNumber).padStart(4, "0"));
      tx.set(attemptRef, {
        attemptNumber,
        driverId: uid,
        outcome: "accepted",
        actorRole: "driver",
        actorUid: uid,
        offeredAt: ride.offerCreatedAt ?? ride.createdAt ?? null,
        endedAt: now,
        createdAt: now
      });
      Object.assign(update, {
        ...queueFields,
        acceptedDriverId: uid,
        driverId: uid,
        driverQueueStatus: queued ? "queued" : "active",
        acceptedAt: now,
        [queued ? "queuedAt" : "activeAt"]: now,
        dispatchStatus: "accepted",
        riderStatusMessage: queued ? "Your driver is finishing a current ride. You're next in their queue." : policy.message,
        ...(ride.driverRatePerMileCents != null && ride.driverRatePerMinuteCents != null ? {} : serverRateFields(driverSnap?.data(), ride.rideType, acceptanceDemandLevel))
      });
      tx.set(db.collection("drivers").doc(uid), { assignmentUpdatedAt: now }, { merge: true });
      tx.set(db.collection("rideChats").doc(rideId), {
        rideId,
        riderId: ride.riderId,
        driverId: uid,
        participants: [ride.riderId, uid].sort(),
        status: "active",
        createdAt: now,
        updatedAt: now,
        channelOwner: "rydr_backend"
      }, { merge: true });
    }
    const legacyRateFallback = ride.driverRatePerMileCents != null && ride.driverRatePerMinuteCents != null
      ? {}
      : serverRateFields(driverSnap?.data(), ride.rideType);
    const finalRide = {
      ...ride,
      ...legacyRateFallback,
      ...(backendActualDistanceMiles !== null ? { backendActualDistanceMiles } : {}),
      ...(bookingFeeCreditCents > 0 ? { bookingFeeCreditCents } : {}),
      ...update
    };
    let outcome = outcomeSnap.exists ? outcomeSnap.data() : null;
    if (policy.finalizes && !outcome) {
      let calculatedOutcome = calculateOutcome(finalRide, { nowMillis: now.toMillis() });
      if (rydrBankCredit) calculatedOutcome = applyFullRideCredit(calculatedOutcome, true);
      outcome = { rideId, ...calculatedOutcome, calculatedAt: now, createdAt: now, updatedAt: now };
      tx.create(outcomeRef, outcome);
      // The payment worker watches this durable job. Charging must not depend
      // on the rider app remaining open after the lifecycle transition.
      tx.set(db.collection("paymentJobs").doc(rideId), {
        rideId,
        riderId: ride.riderId,
        status: "pending",
        outcomeType: outcome.outcomeType,
        attemptCount: 0,
        createdAt: now,
        updatedAt: now
      }, { merge: true });
      if (bookingCreditSourceRef && outcome.bookingFeeCreditCents > 0) {
        tx.set(bookingCreditSourceRef, {
          replacementBookingFeeCreditUsedByRideId: rideId,
          replacementBookingFeeCreditUsedAt: now
        }, { merge: true });
      }
      if (rydrBankCredit) {
        tx.update(rydrBankCredit.codeRef, { status: "used", usedRideId: rideId, reservedRideId: null, usedAt: now });
        tx.set(db.collection("users").doc(rydrBankCredit.ownerUid), {
          rydrBank: { codesAvailable: admin.firestore.FieldValue.increment(-1) },
          updatedAt: now
        }, { merge: true });
      }
      Object.assign(update, {
        pricingVersion: outcome.pricingVersion,
        outcomeType: outcome.outcomeType,
        currency: outcome.currency,
        distanceChargeCents: outcome.distanceChargeCents,
        timeChargeCents: outcome.timeChargeCents,
        timeAdjustmentCents: outcome.timeAdjustmentCents,
        driverMinimumFareCents: outcome.minimumFareCents,
        minimumFareAdjustmentCents: outcome.minimumFareAdjustmentCents,
        rideSubtotalCents: outcome.rideSubtotalCents,
        bookingFeeBeforeCreditCents: outcome.bookingFeeBeforeCreditCents,
        bookingFeeCreditCents: outcome.bookingFeeCreditCents,
        bookingFeeCents: outcome.bookingFeeCents,
        waitChargeCents: outcome.waitChargeCents,
        cancellationFeeCents: outcome.cancellationFeeCents,
        grossChargeCents: outcome.grossChargeCents,
        promotionDiscountCents: outcome.promotionDiscountCents,
        appliedRydrBankCredit: outcome.appliedRydrBankCredit === true,
        finalRiderChargeCents: outcome.finalRiderChargeCents,
        driverPayoutCents: outcome.driverPayoutCents,
        platformShareCents: outcome.platformShareCents,
        backendActualDistanceMiles: finalRide.backendActualDistanceMiles ?? null,
        proratedCancellationChargeCents: outcome.outcomeType === "mid_ride_cancellation" ? outcome.finalRiderChargeCents : null,
        proratedCancellationDistanceMiles: outcome.outcomeType === "mid_ride_cancellation"
          ? outcome.calculationInputs.billableDistance
          : null,
        cancellationTotalChargeCents: outcome.outcomeType === "rider_cancellation" ? outcome.finalRiderChargeCents : null,
        financialOutcomeStatus: "finalized",
        paymentStatus: "pending"
      });
    }
    // Legacy builds have no server-side Skip action. Only opt in builds that can resolve the hold.
    if (action === "complete" && ratingHandoff) {
      tx.set(safety.decisionRef(db, uid), {
        rideId, createdAt: now, status: "completed", riderName: ride.riderName ?? "Rydr rider",
        pickup: ride.pickup ?? "", dropoff: ride.dropoff ?? "", rideType: ride.rideType ?? "Rydr",
        financialOutcomeStatus: "finalized", driverPayoutCents: outcome.driverPayoutCents, paymentStatus: "pending"
      });
    }
    if (!policy.requestOnly) tx.set(rideRef, !rideSnap.exists || action === "driver_accept" ? { ...ride, ...update } : update, { merge: true });
    tx.set(requestRef, update, { merge: true });
    if (ride.scheduledRideId && policy.finalizes) {
      tx.set(db.collection("scheduledRideRequests").doc(ride.scheduledRideId), {
        status: action === "complete" ? "completed" : "cancelled",
        terminalReason: action,
        updatedAt: now
      }, { merge: true });
    }
    if (action === "driver_accept") tx.set(signalRef, { status: "accepted", updatedAt: now }, { merge: true });
    if (action.endsWith("cancel")) tx.set(signalRef, { status: "cancelled", updatedAt: now }, { merge: true });
    if (policy.finalizes && !policy.requestOnly) {
      tx.set(db.collection("rideChats").doc(rideId), { status: "closed", closedAt: now, updatedAt: now }, { merge: true });
    }
    return {
      status: resolvedStatus,
      outcome,
      duplicate: false,
      scheduledRideId: policy.finalizes ? ride.scheduledRideId ?? null : null
    };
  });

  if (result.scheduledRideId && policy.finalizes) {
    await closeScheduledRideListings(
      db,
      result.scheduledRideId,
      admin.firestore.Timestamp.now(),
      action === "complete" ? "completed" : "cancelled"
    );
  }

  if (action === "driver_accept" && !result.duplicate) {
    try {
      await calculateAndStoreRideRouteEstimate({ rideId, uid });
    } catch (routeError) {
      if (process.env.NODE_ENV !== "test") {
        console.warn("Ride accepted before Apple Maps route estimation completed", {
          rideId,
          message: routeError.message
        });
      }
    }
  }

  const { scheduledRideId: _, ...publicResult } = result;
  return publicResult;
}

module.exports = { transitionRide, ACTIONS, serverRateFields };
