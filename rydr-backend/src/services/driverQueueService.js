const safety = require("./ridePairSafety");
const { driverAccess } = require("./driverAccessPolicy");
const { premiumRideAllowed } = require("../../firebase/functions/src/services/premiumVehiclePolicy");
const { admin, getFirestore } = require("../config/firebase");

const ACTIVE_STATUSES = new Set(["arrived", "waitingForRider", "waitingAtStop", "accepted", "enRouteToPickup", "navigatingToPickup", "arrivedAtPickup", "inProgress", "navigatingToStop", "arrivedAtStop", "navigatingToDropoff"]);

function error(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function millis(value) {
  if (!value) return Number.MAX_SAFE_INTEGER;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (Number.isFinite(value?._seconds)) return value._seconds * 1000;
  if (Number.isFinite(value?.seconds)) return value.seconds * 1000;
  return Number.MAX_SAFE_INTEGER;
}

function queuedCandidates(documents) {
  return documents
    .filter((doc) => doc.data().driverQueueStatus === "queued" && doc.data().status === "accepted")
    .sort((a, b) => {
      const left = a.data();
      const right = b.data();
      return millis(left.queuedAt ?? left.acceptedAt ?? left.createdAt) - millis(right.queuedAt ?? right.acceptedAt ?? right.createdAt)
        || a.id.localeCompare(b.id);
    });
}

async function promoteNextQueuedRide({ driverId, requestId, expectedRideId, db = getFirestore(), routeProvider, monitor = false }) {
  if (!requestId || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) throw error("requestId is required", 400);
  const result = await db.runTransaction(async (tx) => {
    // Selection and promotion belong to one transaction so a concurrent
    // lifecycle update cannot create two active rides for the same driver.
    const driverRef = db.collection("drivers").doc(driverId);
    const driver = await tx.get(driverRef);
    const compliance = await tx.get(db.collection("platformConfig").doc("driverCompliance"));
    const snapshot = await tx.get(db.collection("rides").where("driverId", "==", driverId).where("status", "in", [...ACTIVE_STATUSES]));
    const docs = snapshot.docs;
    const duplicate = docs.find((doc) => doc.data().lastQueuePromotionRequestId === requestId);
    if (duplicate) {
      return { promoted: true, rideId: duplicate.id, status: duplicate.data().status, duplicate: true };
    }
    const active = docs.find((doc) => ACTIVE_STATUSES.has(doc.data().status) && doc.data().driverQueueStatus !== "queued");
    if (active && !monitor) throw error("Driver still has an active ride", 409);
    const candidate = queuedCandidates(docs)[0];
    if (!candidate) return { promoted: false, rideId: null, status: null };
    if (expectedRideId && candidate.id !== expectedRideId) throw error("Only the next queued ride may be promoted", 409);
    const ride = candidate.data();
    if (await safety.blocked(db, ride.riderId, driverId, tx)) return { release: candidate.id, unavailable: true };
    if (await safety.pendingRating(db, driverId, tx)) {
      return { promoted: false, rideId: null, status: "awaitingRating" };
    }
    if (!driver.exists || !driverAccess(driver.data(), compliance.data() || {}).allowed || !premiumRideAllowed(driver.data(), ride.rideType)) {
      throw error("Current driver approval, documents, and vehicle verification are required", 403);
    }
    const requestRef = db.collection("rideRequests").doc(candidate.id);
    const now = admin.firestore.Timestamp.now();
    const { queueEstimate, point, leg } = require("./queueEligibility");
    if (active) {
      const current = active.data();
      const estimate = await queueEstimate(current, ride.pickupCoordinate, routeProvider, now.toMillis(), true);
      const changedRoute = ["navigatingToStop", "arrivedAtStop", "waitingAtStop"].includes(current.status);
      const delayed = changedRoute || (estimate && estimate.durationSeconds > 600);
      const fields = {
        queueEstimate: estimate, queueDelayed: Boolean(delayed),
        riderStatusMessage: delayed ? "Pickup delayed. You can cancel at no charge." : "Your driver is finishing a nearby ride."
      };
      tx.set(candidate.ref, fields, { merge: true });
      tx.set(requestRef, fields, { merge: true });
      return { promoted: false, rideId: candidate.id, status: ride.status };
    }
    let pickupEstimate = null;
    if (ride.queueRequiresRecheck) {
      const location = (await tx.get(db.collection("driver_status").doc(driverId))).data()?.location;
      const origin = point(location), pickup = point(ride.pickupCoordinate);
      const fresh = now.toMillis() - (location?.updatedAt?.toMillis?.() || 0) <= 90000;
      const route = fresh && origin && pickup
        ? await leg(routeProvider || require("./appleMapsService").getDirections, origin, pickup, now.toMillis()) : null;
      if (!route || route.miles > 4 || route.seconds > 600) return { release: candidate.id };
      pickupEstimate = { durationSeconds: route.seconds, distanceMiles: route.miles, calculatedAtMillis: now.toMillis() };
    }
    const update = {
      queueRequiresRecheck: false, queueDelayed: false, queueEstimate: null, pickupEstimate,
      driverQueueStatus: "active",
      activeAt: now,
      queuedRideStartedAt: now,
      riderStatusMessage: "Your driver is on the way.",
      queuePromotionOwner: "backend",
      lastQueuePromotionRequestId: requestId,
      updatedAt: now
    };
    tx.set(driverRef, { assignmentUpdatedAt: now }, { merge: true });
    tx.set(candidate.ref, update, { merge: true });
    tx.set(requestRef, update, { merge: true });
    return { promoted: true, rideId: candidate.id, status: ride.status, duplicate: false };
  });
  if (!result.release) return result;
  // Finalize through the standard financial path, only if the ride is still queued.
  await require("./rideLifecycleService").transitionRide({
    rideId: result.release, action: "admin_cancel", actorRole: "admin", uid: "queue_service",
    reason: result.unavailable ? "Match no longer available" : "Pickup no longer reachable after previous trip cancellation", requestId, queueRelease: true
  });
  return { promoted: false, rideId: null, status: "adminCancelled" };
}

module.exports = { promoteNextQueuedRide, queuedCandidates, ACTIVE_STATUSES };
