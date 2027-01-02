const test = require("node:test");
const assert = require("node:assert/strict");
const { publicDriverProjection, driverCanFinishBeforeScheduledPickup } = require("../src/services/rideMatchService");
const { hasCurrentOnlinePresence } = require("../src/services/driverPresenceService");

test("match candidates expose only rider-safe display data", () => {
  const projection = publicDriverProjection({
    displayName: "Taylor Driver",
    driverSex: "female",
    email: "private@example.com",
    phoneNumber: "+15555550123",
    profilePhotoURL: "https://example.com/profile.jpg",
    vehicle: { color: "Black", year: 2025, make: "Toyota", model: "Camry", licensePlate: "PRIVATE" },
    rating: 4.9,
    ratingCount: 31,
    completedRideCount: 84,
    acceptanceRate: 96,
    compliments: ["Safe driver", "Great conversation"]
  }, { latitude: 33.749, longitude: -84.388 });

  assert.equal(projection.displayName, "Taylor");
  assert.equal(projection.vehicleSummary, "Black 2025 Toyota Camry");
  assert.deepEqual(projection.approximateLocation, { lat: 33.749, lng: -84.388 });
  assert.equal(projection.driverSex, undefined);
  assert.equal(projection.email, undefined);
  assert.equal(projection.phoneNumber, undefined);
  assert.equal(projection.licensePlate, undefined);
});

test("match candidate projection supplies stable display fallbacks", () => {
  const projection = publicDriverProjection({}, { latitude: 1, longitude: 2 });
  assert.equal(projection.displayName, "Rydr Driver");
  assert.equal(projection.vehicleSummary, "Verified Rydr vehicle");
  assert.equal(projection.rating, 5);
});

test("match candidate projection prefers the driver's real first name over a username", () => {
  const projection = publicDriverProjection({
    firstName: "Khristoffer",
    lastName: "Nunnally",
    displayName: "nunster2005"
  }, { latitude: 1, longitude: 2 });
  assert.equal(projection.displayName, "Khristoffer");
});

test("online presence must have a current backend lease", () => {
  const now = Date.UTC(2026, 9, 9, 12);
  assert.equal(hasCurrentOnlinePresence({
    isOnline: true,
    availabilityStatus: "available",
    presenceExpiresAt: { toMillis: () => now + 60_000 }
  }, now), true);
  assert.equal(hasCurrentOnlinePresence({
    isOnline: true,
    availabilityStatus: "available",
    presenceExpiresAt: { toMillis: () => now - 1 }
  }, now), false);
});

test("live matching protects enough time to finish and reach a scheduled pickup", async () => {
  const now = Date.UTC(2026, 9, 9, 12);
  const lockDoc = {
    id: "scheduled-1",
    data: () => ({
      scheduledRideId: "scheduled-1",
      scheduledPickupAt: now + 45 * 60 * 1000,
      pickupCoordinate: { lat: 33.75, lng: -84.39 }
    })
  };
  const db = {
    collection: () => ({
      doc: () => ({
        collection: () => ({
          where: () => ({ limit: () => ({ get: async () => ({ docs: [lockDoc] }) }) })
        })
      })
    })
  };
  const durations = [5 * 60, 10 * 60];
  const allowed = await driverCanFinishBeforeScheduledPickup({
    candidate: { id: "driver-1", location: { latitude: 33.7, longitude: -84.4 } },
    db,
    pickup: { latitude: 33.71, longitude: -84.41 },
    dropoff: { latitude: 33.73, longitude: -84.4 },
    tripDurationSeconds: 15 * 60,
    routeProvider: async () => ({ route: { durationSeconds: durations.shift() } }),
    nowMillis: now
  });
  assert.equal(allowed, true);
});

test('pickup ETA uses the driver-to-pickup road route, independently of trip duration', async()=>{
 const {pickupEstimate}=require('../src/services/rideMatchService');
 const origin={latitude:33.7,longitude:-84.4}, pickup={latitude:33.8,longitude:-84.3};
 const eta=await pickupEstimate({candidate:{location:origin},pickup,nowMillis:1000,routeProvider:async request=>{assert.deepEqual(request.origin,origin);assert.deepEqual(request.destination,pickup);return{route:{durationSeconds:960,distanceMeters:16093.44}}}});
 assert.equal(eta.durationSeconds,960);assert.equal(eta.distanceMiles,10);assert.equal(eta.calculatedAtMillis,1000);
});
test('pickup route failure or invalid duration reports unavailable rather than a misleading estimate',async()=>{
 const {pickupEstimate}=require('../src/services/rideMatchService');const input={candidate:{location:{}},pickup:{},nowMillis:0};
 assert.equal(await pickupEstimate({...input,routeProvider:async()=>{throw Error('offline')}}),null);
 assert.equal(await pickupEstimate({...input,routeProvider:async()=>({route:{durationSeconds:NaN,distanceMeters:1}})}),null);
});

test('a stalled pickup ETA provider cannot hold the match request open indefinitely',async()=>{
 const {pickupEstimate}=require('../src/services/rideMatchService');
 const result=await pickupEstimate({candidate:{location:{}},pickup:{},nowMillis:0,timeoutMillis:5,routeProvider:()=>new Promise(()=>{})});
 assert.equal(result,null);
});

test("sessions rank by saved rider preference and canonical driver disclosures", async () => {
  const {createRideMatchSession} = require('../src/services/rideMatchService');
  const now = require('../src/config/firebase').admin.firestore.Timestamp.now();
  const reads = [], writes = [];
  const drivers = Object.fromEntries(['a','b'].map((id,i)=>[id, {
    driverApprovalStatus:'approved',driverSignupCompleted:true,driverSex:i?'female':'male',
    rateCardUpdatedAt:now,tierRates:{'Rydr Go':{minimumFare:5,perMile:1,perMinute:0.2}},eligibleRideTypes:['Rydr Go']
  }]));
  function ref(path) {
    return {path,id:path.split('/').at(-1),collection:key=>ref(`${path}/${key}`),doc:(id='session')=>ref(`${path}/${id}`),where:()=>ref(path),limit:()=>ref(path),
      async get() {
        reads.push(path);
        if(path.startsWith("ridePairBlocks/")) return {exists:false};
        if(path==='publicDriverProfiles') return {docs:Object.keys(drivers).map(id=>({id,data:()=>({isOnline:true,driverSex:'female',approximateLocation:{lat:33.749,lng:-84.388}})}))};
        if(path==='rides'||path.endsWith('/scheduledRideLocks')) return {docs:[]};
        const value=path==='riders/authenticated-rider/ridePreferences/current'?{genderPreference:'Female'}
          :path==='platformConfig/stripeRuntime'?{status:'ready',mode:'test'}
          :path.startsWith('drivers/')?drivers[path.split('/')[1]]
          :path.startsWith('driver_status/')?{isOnline:true,availabilityStatus:'available',presenceExpiresAt:{toMillis:()=>now.toMillis()+60000},location:{lat:33.749,lng:-84.388}}:{};
        return {id:this.id,exists:true,data:()=>value};
      },async create(value){writes.push(value);}
    };
  }
  const db={collection:key=>ref(key),getAll:(...refs)=>Promise.all(refs.map(r=>r.get()))};
  const result=await createRideMatchSession({riderId:'authenticated-rider',now,db,
    payload:{rideType:'Rydr Go',pickupCoordinate:{lat:33.749,lng:-84.388},dropoffCoordinate:{lat:33.77,lng:-84.36},genderPreference:'Male'},
    routeProvider:async()=>({route:{distanceMeters:5000,durationSeconds:600}})});
  assert.deepEqual(result.candidates.map(c=>c.driverId),['b','a']);
  assert.ok(reads.includes('riders/authenticated-rider/ridePreferences/current'));
  assert.deepEqual(writes[0].candidateIds,['b','a']);
});

const { quickMatchCandidate } = require("../src/services/rideMatchService");
const option = (price, seconds) => ({
  estimatedRiderTotalCents: price,
  pickupEstimate: seconds == null ? null : { durationSeconds: seconds }
});

test("Quick Match considers quotes beyond the three cards and includes exactly ten minutes", () => {
  const best = option(1010, 600);
  assert.equal(quickMatchCandidate([option(2000, 30), option(1300, 400), option(1900, 310), best]), best);
});

test("Quick Match above ten minutes selects fastest pickup, even if another cheaper ride is within ten", () => {
  const fastest = option(2200, 100);
  assert.equal(quickMatchCandidate([option(900, 601), option(1200, 300), fastest]), fastest);
  assert.equal(quickMatchCandidate([option(900, 900), option(1200, 700)]).estimatedRiderTotalCents, 1200);
});

test("Quick Match skips missing ETAs and breaks fare ties by pickup time", () => {
  const winner = option(1200, 100);
  assert.equal(quickMatchCandidate([option(800, null), option(1200, 500), winner]), winner);
  assert.equal(quickMatchCandidate([option(100, null)]), undefined);
  assert.equal(quickMatchCandidate([]), undefined);
});

test("manual choice presents at most three drivers by pickup time, regardless of fare", () => {
  const { closestDrivers } = require("../src/services/rideMatchService");
  const pool = Array.from({length:20}, (_, i) => option(100+i, 600-i));
  assert.deepEqual(closestDrivers(pool), [pool[19], pool[18], pool[17]]);
  assert.deepEqual(closestDrivers([option(300,null),pool[0]]),[pool[0],option(300,null)]);
});

test("match sessions expose only the chosen quote and rerank after a driver cancellation", async () => {
  const { createRideMatchSession } = require("../src/services/rideMatchService");
  const ids = ["a","b","c","d"];
  const records = {"platformConfig/stripeRuntime": {mode:"test",status:"ready"}};
  ids.forEach((id,i) => {
    records["drivers/"+id] = {
      driverSignupCompleted:true, isApproved:true, accountStatus:"active", rateCardUpdatedAt:{seconds:1},
      tierRates:{go:{minimumFare:20-i,perMile:1,perMinute:0.28}}
    };
    records["publicDriverProfiles/"+id] = {
      isOnline:true, standardDispatchEnabled:true, eligibleRideTypes:["Rydr Go"],
      approximateLocation:{lat:33.751+i/1000,lng:-84.39}
    };
    records["driver_status/"+id] = {
      isOnline:true, availabilityStatus:"available", presenceExpiresAt:{seconds:4000000000}
    };
  });
  let stored;
  const assignments = {};
  const collection = path => ({
    where(field,op,value){if(field==="driverId") this.driver=value;return this;}, limit(){return this;},
    async get(){
      if (path==="rides") return {docs:(assignments[this.driver] || []).map(ride=>({data:()=>ride}))};
      return {docs:path==="publicDriverProfiles" ? await db.getAll(...ids.map(id=>this.doc(id))) : []};},
    doc(id="session"){
      const key = path+"/"+id;
      return {id, collection:name=>collection(key+"/"+name),
        async get(){return {id,exists:!!records[key],data:()=>records[key]};},
        async create(value){stored=value;}};
    }
  });
  const db = {collection,getAll:(...refs)=>Promise.all(refs.map(ref=>ref.get()))};
  let times = [30,90,200,600];
  const match = (matchMode,excludedDriverIds=[],preferAvailable=false,favoriteDriverId=null) => createRideMatchSession({
    riderId:"rider", db,
    payload:{matchMode,excludedDriverIds,preferAvailable,favoriteDriverId,rideType:"Rydr Go",pickupCoordinate:{lat:33.75,lng:-84.39},
      dropoffCoordinate:{lat:33.8,lng:-84.3}},
    routeProvider:async ({origin})=>({route:{distanceMeters:2000,
      durationSeconds:times[Math.round((origin.latitude-33.751)*1000)] ?? 300}})
  });
  assert.deepEqual((await match("manual")).candidates.map(c=>c.driverId),["a","b","c"]);
  assert.deepEqual((await match("quick")).candidates.map(c=>c.driverId),["d"]);
  assert.deepEqual(stored.candidateIds,["d"]);
  records["favoriteDriverLists/rider"] = {ids:["a"]};
  records["driver_status/a"].selectedRideTypes = ["Rydr Go"];
  const targeted = (await match("quick",[],false,"a")).candidates;
  assert.deepEqual(targeted.map(c=>c.driverId),["a"]);
  assert.equal(stored.favoriteDriverId,"a");
  assert.deepEqual(targeted[0].driver.approximateLocation,{lat:33.75,lng:-84.39});
  assert.equal(targeted[0].pickupEstimate.distanceMiles,undefined);
  await assert.rejects(match("quick",[],false,"b"));
  await assert.rejects(match("manual",[],false,"a"));
  records["favoriteDriverPreferences/a"] = {enabled:false};
  await assert.rejects(match("quick",[],false,"a"));
  times = [200,90,601,120];
  assert.deepEqual((await match("quick",["d"])).candidates.map(c=>c.driverId),["b"]);
  assert.deepEqual(stored.candidateIds,["b"]);
  assert.equal((await match(undefined)).candidates.length,4);
  times = [70,80,90,100];
  const trip = {status:"inProgress", rideStartedAt:true, driverLocation:{lat:33.751,lng:-84.39,updatedAt:{toMillis:()=>Date.now()}},
    dropoffCoordinate:{lat:33.752,lng:-84.39}};
  assignments.d = assignments.c = [trip];
  assignments.b = [{status:"arrivedAtPickup"}];
  const first = (await match("quick")).candidates[0];
  assert.equal(first.driverId,"d");
  assert.equal(first.finishingRide,true);
  assert.equal(first.pickupEstimate.durationSeconds,210);
  assert.deepEqual(first.driver.approximateLocation,{lat:33.75,lng:-84.39});
  assert.equal((await match("quick",["d"],true)).candidates[0].driverId,"a");
  assert.equal((await match("quick",["d","a"],true)).candidates[0].driverId,"c");
  assert.deepEqual((await match("manual")).candidates.map(c=>c.driverId),["a","c","d"]);
  const { pairRef } = require("../src/services/ridePairSafety");
  records["ridePairBlocks/"+pairRef(db,"d","rider").id] = {needsReview:false};
  assert.deepEqual((await match("manual")).candidates.map(c=>c.driverId),["a","c"]);
  assert.equal((await match("quick")).candidates[0].driverId,"c");
  records["driverRatingDecisions/c"] = {rideId:"past"};
  assert.deepEqual((await match("manual")).candidates.map(c=>c.driverId),["a"]);
});
