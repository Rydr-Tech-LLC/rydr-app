const { getFirestore } = require("../config/firebase");
const { getDirections } = require("./appleMapsService");
const { assignments, queueEstimate, leg, point } = require("./queueEligibility");
const { hasCurrentOnlinePresence, isApprovedDriver } = require("./driverPresenceService");
const { premiumRideAllowed } = require("../../firebase/functions/src/services/premiumVehiclePolicy");
const { tierFor } = require("./rideFinancialService");
const { distanceMiles } = require("./driverMatchingService");
const safety = require("./ridePairSafety");

const listRef = (db, uid) => db.collection("favoriteDriverLists").doc(uid);
const preferenceRef = (db, uid) => db.collection("favoriteDriverPreferences").doc(uid);
const read = (ref, tx) => tx ? tx.get(ref) : ref.get();
const idsFor = async (db, uid, tx) => (await read(listRef(db, uid), tx)).data()?.ids ?? [];
const enabled = async (db, uid, tx) => (await read(preferenceRef(db, uid), tx)).data()?.enabled !== false;

async function changeFavorite(db, tx, uid, driverId, add) {
  const ids = await idsFor(db, uid, tx);
  if (add && ids.includes(driverId)) return;
  if (add && ids.length >= 10) throw Object.assign(new Error("Your favorites list is full. Remove a driver or uncheck the heart to continue."), {statusCode:409});
  tx.set(listRef(db, uid), { ids: add ? [...ids, driverId] : ids.filter(id => id !== driverId) });
}

async function canTarget(db, riderId, driverId, tx) {
  if (typeof driverId !== "string" || !driverId || driverId.includes("/") || driverId === riderId) return false;
  return (await idsFor(db, riderId, tx)).includes(driverId) && await enabled(db, driverId, tx)
    && !(await safety.blocked(db, riderId, driverId, tx));
}

async function favoritePreference(uid, value, db = getFirestore()) {
  if (typeof value === "boolean") await preferenceRef(db, uid).set({ enabled: value });
  return { enabled: await enabled(db, uid) };
}

async function favorites(uid, payload = {}, db = getFirestore(), provider = getDirections) {
  if (payload.removeId) await db.runTransaction(tx => changeFavorite(db, tx, uid, payload.removeId, false));
  const ids = await safety.allowedIds(db, uid, await idsFor(db, uid));
  const pickup = point(payload.location);
  const now = Date.now();
  const policy = (await db.collection("platformConfig").doc("driverCompliance").get()).data() || {};
  const executive = (await db.collection("platformConfig").doc("rydrExecutive").get()).data() || {};
  const { publicDriverProjection } = require("./rideMatchService");
  const { configuredRateObject } = require("./rideRequestService");
  const drivers = await Promise.all(ids.map(async id => {
    const [profile, presence, accepts] = await Promise.all([
      db.collection("drivers").doc(id).get(), db.collection("driver_status").doc(id).get(), enabled(db,id)
    ]);
    const driver = profile.data() || {}, status = presence.data() || {};
    const location = point(status.location);
    const { displayName, vehicleSummary, rating, profilePhotoURL } = publicDriverProjection(driver, { latitude: 0, longitude: 0 });
    const summary = { id, name: displayName, vehicle: vehicleSummary, rating, photo: profilePhotoURL, status: "offline", rideTypes: [] };
    if (!profile.exists || !accepts || !isApprovedDriver(driver, policy) || !hasCurrentOnlinePresence(status, now)
        || driver.stopRequestsAfterRide || driver.standardDispatchEnabled === false || await safety.pendingRating(db,id)) return summary;
    const types = (status.selectedRideTypes || []).filter(type => {
      if (tierFor(type) === "executive" && (!executive.enabled || executive.betaPaused || !executive.fundingApproved)) return false;
      return !(driver.temporarilyDisabledRideTypes || []).some(t => tierFor(t) === tierFor(type))
        && premiumRideAllowed(driver,type) && configuredRateObject(driver,type);
    });
    const rides = await assignments(db,id);
    if (!types.length) return summary;
    if (!pickup || !location) return { ...summary, status: rides.length ? "busy" : "unknown" };
    if (rides.length) {
      const estimate = rides.length === 1 && await queueEstimate(rides[0].data(), pickup, provider, now);
      return estimate ? { ...summary, status:"finishing", rideTypes:types } : { ...summary, status:"busy" };
    }
    if (distanceMiles(location,pickup) > 10) return { ...summary, status:"outside" };
    const route = await leg(provider,location,pickup,now);
    if (!route) return { ...summary, status:"unknown" };
    return route.miles <= 10 ? { ...summary, status:"nearby", rideTypes:types } : { ...summary, status:"outside" };
  }));
  return { drivers };
}
module.exports = { favorites, favoritePreference, changeFavorite, canTarget, idsFor };
