const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizePhone, linkedProviders, canonicalRiderProfile, validateDriverFinalization, driverFinalizationFields } = require("../src/services/accountIdentityService");

test("account identity accepts only normalized verified phone numbers", () => {
  assert.equal(normalizePhone("+16783220004"), "+16783220004");
  assert.equal(normalizePhone("6783220004"), null);
});

test("account identity derives linked providers from the verified token", () => {
  assert.deepEqual(linkedProviders({ firebase: { identities: { phone: ["+1"], password: ["a@b.com"] }, sign_in_provider: "phone" } }), ["password", "phone"]);
});

test("rider account finalization validates and normalizes canonical profile input", () => {
  const profile = canonicalRiderProfile({
    firstName: "  Khris ", lastName: " Nunnally ", preferredName: " Khris ", email: " KHRIS@EXAMPLE.COM ",
    address: { street: "1 Main St", city: "Atlanta", state: "GA", zip: "30303" },
    agreedToTerms: true, betaWaiverAccepted: true, verificationRequested: true
  });
  assert.equal(profile.email, "khris@example.com");
  assert.equal(profile.firstName, "Khris");
  assert.equal(profile.address.line2, "");
  assert.equal(profile.verificationRequested, true);
});

test("rider account finalization rejects missing consent", () => {
  assert.throws(() => canonicalRiderProfile({
    firstName: "Khris", lastName: "Nunnally", email: "k@example.com",
    address: { street: "1 Main St", city: "Atlanta", state: "GA", zip: "30303" },
    agreedToTerms: true, betaWaiverAccepted: false
  }), /terms and beta waiver/i);
});

test("driver account finalization requires every server-confirmed onboarding gate", () => {
  const complete = {
    firstName: "Khris",
    lastName: "Nunnally",
    email: "khris@example.com",
    license: { number: "D12345", state: "GA" },
    licenseStepCompleted: true,
    vehicle: { make: "Toyota", model: "Camry", year: 2025, plate: "SAFE1" },
    vehicleStepCompleted: true,
    betaWaiverAccepted: true,
    betaWaiverVersion: "2026-07-04",
    identityVerified: true,
    identityVerificationStepCompleted: true,
    backgroundCheckStepCompleted: true,
    stripePayoutsEnabled: true,
    payoutsStepCompleted: true
  };
  assert.doesNotThrow(() => validateDriverFinalization(complete));
  const pending = { ...complete, identityVerified: false, identityVerificationStepCompleted: false, identityStatus: "processing", stripeIdentityVerificationId: "vs_confirmed123", isApproved: true, driverApprovalStatus: "approved" };
  assert.doesNotThrow(() => validateDriverFinalization(pending));
  const patch = driverFinalizationFields(pending, "now");
  assert.equal(patch.driverSignupCompleted, true);
  assert.equal(patch.driverApprovalStatus, "pending");
  assert.equal(patch.isApproved, false);
  assert.equal(patch.canGoOnline, false);
  assert.equal(patch.isOnline, false);
  assert.equal(patch.online, false);
  assert.equal(patch.identityVerified, undefined);
  const { isApprovedDriver } = require("../src/services/driverPresenceService");
  assert.equal(isApprovedDriver({ ...pending, ...patch }), false);
  assert.equal(driverFinalizationFields({ ...pending, driverApprovalStatus: "rejected" }, "now").driverApprovalStatus, "rejected");
  assert.throws(() => validateDriverFinalization({ ...pending, stripeIdentityVerificationId: null }), /identity verification/i);
  for (const identityStatus of ["requires_input", "canceled", "not_started", "unknown"]) {
    assert.throws(() => validateDriverFinalization({ ...pending, identityStatus }), /identity verification/i);
  }
  assert.throws(() => validateDriverFinalization({ ...complete, identityVerified: false }), /identity verification/i);
  assert.throws(() => validateDriverFinalization({ ...complete, stripePayoutsEnabled: false }), /payout onboarding/i);
  assert.throws(() => validateDriverFinalization({ ...complete, betaWaiverVersion: "old" }), /beta waiver/i);
});

for (const role of ["rider", "driver"]) {
  test(role + " signup and finalization work without invitations and enforce verified phone ownership", async () => {
    const { syncAccountIdentity, finalizeAccountProfile, BETA_WAIVER_VERSION } = require("../src/services/accountIdentityService");
    const records = new Map();
    const db = {
      collection(name) {
        assert.ok(["riders","drivers","accountLinks","driverPhoneIndex","riderPhoneIndex"].includes(name));
        return { doc: id => name + "/" + id };
      },
      runTransaction: work => work({
        get: key => ({exists: records.has(key), data: () => records.get(key)}),
        set: (key, data) => records.set(key, {...records.get(key), ...data})
      })
    };
    const account = {uid:"new",role,db,token:{phone_number:"+14045550191"},acceptBetaWaiver:true};
    await assert.rejects(syncAccountIdentity({...account,token:{}}), /verified Firebase phone/);
    await syncAccountIdentity(account);
    await assert.rejects(syncAccountIdentity({...account,uid:"other"}), /linked to another account/);
    const profile = role + "s/new";
    const payload = {firstName:"Taylor",lastName:"Lee",email:"taylor@example.com",
      address:{street:"1 Main St",city:"Atlanta",state:"GA",zip:"30303"},agreedToTerms:true,betaWaiverAccepted:true};
    if (role === "driver") {
      await assert.rejects(finalizeAccountProfile(account), /driver name/);
      Object.assign(records.get(profile), payload, {
        license:{number:"D12345",state:"GA"},licenseStepCompleted:true,
        vehicle:{make:"Toyota",model:"Camry",year:2025,plate:"TEST1"},vehicleStepCompleted:true,
        identityVerified:true,identityVerificationStepCompleted:true,backgroundCheckStepCompleted:true,
        stripePayoutsEnabled:true,payoutsStepCompleted:true
      });
    }
    await finalizeAccountProfile({...account,payload});
    const saved = records.get(profile);
    assert.equal(saved.betaWaiverVersion,BETA_WAIVER_VERSION);
    assert.equal(saved[role+"SignupCompleted"],true);
    if (role === "driver") assert.notEqual(saved.isApproved,true);
  });
}
