// Run for each workspace before enabling new matching. Dry run unless --apply is passed.
// node scripts/backfillRidePairBlocks.js live-beta --apply
const { runInWorkspace } = require("../src/services/workspaceContext");
const { getFirestore } = require("../src/config/firebase");
const { pairRef, blockFields } = require("../src/services/ridePairSafety");

async function backfill(db, apply = false) {
  let reviewed = 0, skipped = 0;
  for (const name of ["driverRatings", "riderRatings"]) {
    const query = db.collection(name).where("rating", ">=", 1).where("rating", "<=", 3).limit(300);
    let cursor;
    do {
      const page = await (cursor ? query.startAfter(cursor) : query).get();
      const pairs = new Map();
      for (const doc of page.docs) {
        const { riderId, driverId, rating } = doc.data();
        if (!riderId || !driverId || !Number.isInteger(rating)) { skipped++; continue; }
        const ref = pairRef(db, riderId, driverId);
        pairs.set(ref.id, { ref, fields: blockFields(riderId, driverId) });
        reviewed++;
      }
      if (apply && pairs.size) {
        const batch = db.batch();
        for (const { ref, fields } of pairs.values()) batch.set(ref, fields);
        await batch.commit();
      }
      cursor = page.size === 300 ? page.docs.at(-1) : null;
    } while (cursor);
  }
  return { apply, reviewed, skipped };
}

if (require.main === module) {
  runInWorkspace(process.argv[2], () => backfill(getFirestore(), process.argv[3] === "--apply"))
    .then(console.log).catch(err => { console.error(err.message); process.exitCode = 1; });
}
module.exports = { backfill };
