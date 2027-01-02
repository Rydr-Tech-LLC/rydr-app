const test = require("node:test");
const assert = require("node:assert/strict");
const { driverEarningsSummary } = require("../src/services/driverInsightsService");

function ride(time, driverPayoutCents) {
  const completedAt = { toMillis: () => Date.parse(time) };
  const data = { completedAt, updatedAt: completedAt, driverPayoutCents };
  return { data: () => data };
}

async function total(rides, time, timeZone = "America/New_York") {
  const db = { collection(name) {
    const rows = name === "rides" ? rides : [];
    let offset = 0;
    return {
      where() { return this; }, orderBy() { return this; }, limit() { return this; },
      startAfter(doc) { offset = rows.indexOf(doc) + 1; return this; },
      get() {
        const docs = rows.slice(offset, offset + 200);
        return { docs, size: docs.length };
      }
    };
  }};
  return (await driverEarningsSummary({ uid: "driver", db, now: new Date(time), timeZone })).todayCents;
}

test("cash-out leaves earnings intact, next trip adds, local 00:01 rolls over", async () => {
  const rides = [ride("2027-01-11T15:00:00Z", 1250)];
  assert.equal(await total(rides, "2027-01-11T16:00:00Z"), 1250);
  Object.assign(rides[0].data(), { paidOut: true, updatedAt: { toMillis: () => Date.parse("2027-01-11T18:00:00Z") } });
  assert.equal(await total(rides, "2027-01-11T18:00:00Z"), 1250);
  rides.unshift(ride("2027-01-12T05:00:30Z", 700));
  assert.equal(await total(rides, "2027-01-12T05:00:59.999Z"), 1950);
  assert.equal(await total(rides, "2027-01-12T05:01:00Z"), 0);
  rides.unshift(ride("2027-01-12T05:01:00Z", 950));
  assert.equal(await total(rides, "2027-01-12T05:01:00Z"), 950);
  assert.equal(await total(rides, "2027-01-12T05:01:00Z", "America/Los_Angeles"), 2900);
});

test("both repeated fall-back hours count and a full first page does not truncate today", async () => {
  const rides = Array.from({ length: 200 }, () => ride("2027-11-07T06:30:00Z", 100));
  rides.push(ride("2027-11-07T05:30:00Z", 200));
  assert.equal(await total(rides, "2027-11-08T05:00:59Z"), 20200);
});
