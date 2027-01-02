// Account order must not matter, including when participants switch roles.
function pairRef(db, first, second) {
  if (!first || !second) throw Object.assign(new Error("Missing ride participant"), { statusCode: 409 });
  const key = Buffer.from(JSON.stringify([first, second].sort())).toString("base64url");
  return db.collection("ridePairBlocks").doc(key);
}

function decisionRef(db, driverId) {
  return db.collection("driverRatingDecisions").doc(driverId);
}

async function blocked(db, riderId, driverId, tx) {
  const ref = pairRef(db, riderId, driverId);
  return (await (tx ? tx.get(ref) : ref.get())).exists;
}

async function requirePair(db, riderId, driverId, tx) {
  if (await blocked(db, riderId, driverId, tx)) {
    throw Object.assign(new Error("This match is no longer available."), { statusCode: 409 });
  }
}

async function allowedIds(db, riderId, ids) {
  if (!ids.length) return [];
  const snapshots = await db.getAll(...ids.map(id => pairRef(db, riderId, id)));
  return ids.filter((_, i) => !snapshots[i].exists);
}

async function pendingRating(db, driverId, tx) {
  const ref = decisionRef(db, driverId);
  return (await (tx ? tx.get(ref) : ref.get())).data()?.rideId ?? null;
}

function blockFields(first, second) {
  return { accounts: [first, second].sort(), needsReview: true };
}

// A late rating can arrive after the next booking. Never interrupt an occupied ride.
async function releaseBlockedPickups(db) {
  const pending = await db.collection("ridePairBlocks").where("needsReview", "==", true).limit(50).get();
  const { assignments } = require("./queueEligibility");
  const { transitionRide } = require("./rideLifecycleService");
  for (const block of pending.docs) {
    const accounts = block.data().accounts;
    for (const driverId of accounts) {
      const docs = await assignments(db, driverId);
      for (const doc of docs) {
        const ride = doc.data();
        if (ride.riderId !== accounts.find(id => id !== driverId) || ride.rideStartedAt || ride.startedAt) continue;
        if (!["accepted", "enRouteToPickup", "navigatingToPickup", "arrivedAtPickup"].includes(ride.status)) continue;
        await transitionRide({ rideId: doc.id, action: "admin_cancel", actorRole: "admin", uid: "matching_service",
          requestId: "unavailable_" + require("node:crypto").randomUUID(), reason: "Match no longer available", pairRelease: true });
      }
    }
    await block.ref.set({ needsReview: false }, { merge: true });
  }
}

module.exports = { blockFields, releaseBlockedPickups, pairRef, decisionRef, blocked, requirePair, allowedIds, pendingRating };
