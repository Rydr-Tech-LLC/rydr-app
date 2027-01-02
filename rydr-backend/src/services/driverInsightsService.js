const { getFirestore } = require("../config/firebase");
function millis(v) { return v?.toMillis?.() ?? (Number(v?._seconds) * 1000 || 0); }
// Older app versions use the same Eastern market as Cash Hub.
function earningsDay(timeZone) {
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "America/New_York" });
  } catch {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });
  }
  // Shift by one minute before comparing local calendar dates, including DST days.
  return milliseconds => formatter.format(milliseconds - 60_000);
}

async function driverEarningsSummary({ uid, timeZone, db = getFirestore(), now = new Date() }) {
  const rideQuery =
    db.collection("rides").where("driverId", "==", uid).where("status", "==", "completed").orderBy("updatedAt", "desc").limit(200);
  const [rides, requests] = await Promise.all([
    rideQuery.get(),
    db.collection("rideRequests").where("driverId", "==", uid).limit(200).get()
  ]);
  const today = new Date(now); today.setHours(0,0,0,0); const month = new Date(now.getFullYear(), now.getMonth(), 1); const week = new Date(today); week.setDate(today.getDate() - ((today.getDay()+6)%7));
  const day = earningsDay(timeZone);
  const currentDay = day(now.getTime());
  const docs = [...rides.docs];
  // Older trips updated during settlement can displace today's trips from page one.
  let page = rides;
  while (page.size === 200 && day(millis(page.docs.at(-1).data().updatedAt)) === currentDay) {
    page = await rideQuery.startAfter(page.docs.at(-1)).get();
    docs.push(...page.docs);
  }
  let todayCents=0, weekCents=0, monthCents=0; const recentTrips=[];
  for (const doc of docs) {
    const d = doc.data();
    const cents = Number(d.driverPayoutCents) || 0;
    const when = millis(d.completedAt ?? d.updatedAt);
    if (when >= month.getTime()) monthCents += cents;
    if (when >= week.getTime()) weekCents += cents;
    if (when <= now.getTime() && day(when) === currentDay) todayCents += cents;
    if (recentTrips.length < 5) recentTrips.push({
      id: doc.id, pickup: d.pickup ?? "Pickup", dropoff: d.dropoff ?? "Drop-off",
      fareCents: cents, completedAt: when ? new Date(when).toISOString() : null
    });
  }
  let accepted=0, declined=0; for(const doc of requests.docs){const s=String(doc.data().status||"").toLowerCase();if(s==="accepted")accepted++;else if(s==="declined"||s==="missed")declined++;}
  return { todayCents, weekCents, monthCents, acceptanceRate: accepted+declined ? accepted/(accepted+declined):null, completionRate: accepted ? Math.min(1,rides.size/accepted):null, recentTrips };
}
module.exports={driverEarningsSummary};
