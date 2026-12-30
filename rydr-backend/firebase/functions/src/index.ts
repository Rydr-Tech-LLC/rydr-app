import { selectedVehicleKey } from "./services/prestineLibraryPolicy";
import { getVehicleSpecificationMatch } from "./services/vehicleSpecificationsService";
import { addSavedDriverVehicle, deleteSavedDriverVehicle } from "./services/driverGarageService";
export { maintainDriverDocumentCompliance, onDriverCompliancePolicyChanged, onDriverComplianceChanged } from "./triggers/driverCompliance";
import { HttpsError } from "firebase-functions/v2/https";
import { onCall, deploymentProject } from "./workspaceFunctions";
import { setGlobalOptions } from "firebase-functions/v2";
import { db, FieldValue } from "./admin";
import { vehicleDecoderService, VinDecodeError } from "./services/vehicleDecoderService";
import { vehicleImageService } from "./services/vehicleImageService";
import { VEHICLE_COLORS, type VehicleColor, type VehicleBodyStyle } from "./types";
import { evaluateVehicleEligibility, mergeDefaultTierRates } from "./services/vehicleEligibilityService";

export { maintainPremiumVehicleEligibility, onExecutiveAvailabilityChanged, onVehicleLibraryEligibilityChanged } from "./triggers/premiumVehicleMaintenance";

// Push notification sender architecture (Part 9 of the beta hardening
// sprint). Each trigger below listens to the same Firestore documents the
// rider/driver apps and Mission Control already write/read, so every
// notification is a reflection of real, persisted server state.
export { queueMondayDriverPayouts, dispatchWeeklyDriverPayout, reconcileDriverPayouts } from "./triggers/weeklyDriverPayouts";
export { onVehicleImageJobWritten, onDriverVehicleImageNeeded, maintainVehicleImageJobs } from "./triggers/vehicleImageJobs";
export { onRideUpdated } from "./triggers/rideNotifications";
export { onRideRequestCreated, onRideRequestRematched, onRideAuthorizationRequired, onRideChatMessageCreated } from "./triggers/rideRequestNotifications";
export { onCashHubRequestCreated, onCashHubConversationCreated, onCashHubMessageCreated, onCashHubRequestUpdated } from "./triggers/cashHubNotifications";
export { maintainCashHubBilling } from "./triggers/cashHubBillingLifecycle";
export { expireCashHubRequests, onCashHubLateReleaseCreated } from "./triggers/cashHubLifecycle";
export { onCashHubBillingUpdated } from "./triggers/cashHubBillingNotifications";
export { onSupportMessageCreated } from "./triggers/supportNotifications";
export { onDriverApprovalDecision } from "./triggers/driverApprovalNotifications";
export { onDriverAutoApprovalEligibility } from "./triggers/driverAutoApproval";
export { onRydrBankCodeCreated, onRydrBankSummaryUpdated } from "./triggers/rydrBankNotifications";
export { onDocumentUploadedForReview } from "./triggers/documentReview";
export { onPaymentJobCreated, onPaidRidePromotionSettlement, onAuthorizationReleaseJobCreated, maintainRidePayments, maintainStandardRides } from "./triggers/paymentJobs";
export { onDriverPublicProfileProjection } from "./triggers/driverPublicProfileProjection";
export { maintainScheduledRides } from "./triggers/scheduledRideJobs";
export { onScheduledRideOpportunityCreated, onScheduledRideUpdated } from "./triggers/scheduledRideNotifications";
export { welcomeDiscordMembers, discordBetaVerification, completeDiscordBetaVerification, revokeDiscordBetaRole } from "./triggers/discordBetaVerification";

const VEHICLE_BODY_STYLES: readonly VehicleBodyStyle[] = [
  "sedan",
  "suv",
  "truck",
  "coupe",
  "hatchback",
  "minivan",
  "crossover",
  "wagon",
  "convertible",
  "van",
  "unknown"
];

function asBodyStyle(value: unknown): VehicleBodyStyle | null {
  return typeof value === "string" && (VEHICLE_BODY_STYLES as readonly string[]).includes(value)
    ? (value as VehicleBodyStyle)
    : null;
}

setGlobalOptions({ region: "us-central1", maxInstances: 20, ...(deploymentProject() === "rydr-test-c7ec1" ? {serviceAccount: "rydr-test-backend@rydr-test-c7ec1.iam.gserviceaccount.com"} : {}) });

function requireAuth(auth: { uid: string } | undefined): { uid: string } {
  if (!auth) {
    throw new HttpsError("unauthenticated", "Sign in is required to use the Vehicle Library System.");
  }
  return auth;
}

function isValidColor(color: unknown): color is VehicleColor {
  return typeof color === "string" && (VEHICLE_COLORS as readonly string[]).includes(color);
}

/**
 * Decodes a VIN via NHTSA (cached in Firestore — see VehicleDecoderService).
 * Callable from both iOS apps and Mission Control (any signed-in user;
 * decoding a VIN reveals nothing sensitive — it's public vehicle spec data).
 *
 * Request:  { vin: string, forceRefresh?: boolean }
 * Response: VinDecodeCacheEntry
 */
export const decodeVin = onCall(async (request) => {
  requireAuth(request.auth);
  const vin = request.data?.vin;
  if (typeof vin !== "string" || vin.trim().length === 0) {
    throw new HttpsError("invalid-argument", "A `vin` string is required.");
  }

  try {
    return await vehicleDecoderService.decode(vin, { forceRefresh: Boolean(request.data?.forceRefresh) });
  } catch (err) {
    if (err instanceof VinDecodeError) {
      const code = err.code === "invalid_vin" ? "invalid-argument" : "unavailable";
      throw new HttpsError(code, err.message);
    }
    throw new HttpsError("internal", "VIN decode failed unexpectedly.");
  }
});

/**
 * Resolves the best matching vehicle image for a make/model/year/color
 * (+ optional trim/body style), running the 5-tier fallback chain via
 * VehicleImageService. Returns `status: "missing"` (never throws) when no
 * image exists anywhere in the chain, so callers can render a local icon.
 *
 * Request:  { make, model, year, color, trim?, bodyStyle? }
 * Response: VehicleImageLookup
 */
export const getVehicleImage = onCall(async (request) => {
  requireAuth(request.auth);
  const { make, model, year, color, trim, bodyStyle } = request.data ?? {};
  if (!make || !model || !year || !color) {
    throw new HttpsError("invalid-argument", "`make`, `model`, `year`, and `color` are required.");
  }
  if (!isValidColor(color)) {
    throw new HttpsError("invalid-argument", `"${color}" is not one of the supported vehicle colors.`);
  }

  return vehicleImageService.getImage({
    make: String(make),
    model: String(model),
    year: Number(year),
    color,
    trim: trim ? String(trim) : null,
    bodyStyle: asBodyStyle(bodyStyle) ?? "unknown"
  });
});

/**
 * The single end-to-end entry point for the driver app's "enter VIN, pick
 * color" flow: decodes the VIN, resolves the matching image, and writes
 * every resulting field onto `drivers/{uid}.vehicle` in one atomic update
 * — so the client never has to orchestrate multiple writes or risk a
 * half-decoded vehicle record. Only the calling driver may submit for
 * their own uid.
 *
 * Request:  { vin: string, color: string }
 * Response: { vehicle: {...fields written...}, vinDecodeStatus, vehicleImageStatus }
 */
export const submitVehicleVin = onCall(async (request) => {
  const auth = requireAuth(request.auth);
  const vin = request.data?.vin;
  const color = request.data?.color;
  const plate = typeof request.data?.plate === "string" ? request.data.plate.trim().toUpperCase().slice(0, 20) : "";

  if (typeof vin !== "string" || vin.trim().length === 0) {
    throw new HttpsError("invalid-argument", "A `vin` string is required.");
  }
  if (!isValidColor(color)) {
    throw new HttpsError("invalid-argument", `A valid \`color\` is required (one of: ${VEHICLE_COLORS.join(", ")}).`);
  }
  if (!plate) throw new HttpsError("invalid-argument", "A valid vehicle plate is required.");

  const driverRef = db.collection("drivers").doc(auth.uid);

  let decoded;
  try {
    decoded = await vehicleDecoderService.decode(vin);
  } catch (err) {
    if (request.data?.addToGarage !== true) await driverRef.set(
      { vinDecodeStatus: "failed", vehicleImageStatus: "missing", updatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
    if (err instanceof VinDecodeError) {
      const code = err.code === "invalid_vin" ? "invalid-argument" : "unavailable";
      throw new HttpsError(code, err.message);
    }
    throw new HttpsError("internal", "VIN decode failed unexpectedly.");
  }

  if (!decoded.make || !decoded.model || !decoded.modelYear) {
    if (request.data?.addToGarage !== true) await driverRef.set(
      { vinDecodeStatus: "failed", vehicleImageStatus: "missing", updatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
    throw new HttpsError("failed-precondition", "NHTSA could not determine the make/model/year for this VIN.");
  }

  const lookup = await vehicleImageService.getImage({
    make: decoded.make,
    model: decoded.model,
    year: decoded.modelYear,
    trim: decoded.trim,
    bodyStyle: decoded.bodyStyle,
    color
  });

  const vehicleFields = {
    vin: decoded.vin,
    vinReportedSeatCapacity: decoded.seatCapacity ?? null,
    vinReportedSeatRows: decoded.seatRows ?? null,
    make: decoded.make,
    model: decoded.model,
    year: decoded.modelYear,
    trim: decoded.trim,
    bodyStyle: decoded.bodyStyle,
    driveType: decoded.driveType,
    fuelType: decoded.fuelTypePrimary,
    color,
    imagePath: lookup.result?.storagePath ?? null,
    imageUrl: lookup.result?.imageUrl ?? null,
    imageMatchTier: lookup.result?.tier ?? null,
    libraryVehicleId: lookup.result?.matchedVehicleId ?? null,
    libraryMatchedColor: lookup.result?.matchedColor ?? null
  };
  const driverSnap = await driverRef.get();
  const driver = driverSnap.data() ?? {};
  const previousVehicle = [driver.vehicle, ...Object.values(driver.savedVehicles ?? {})].find((vehicle: any) => vehicle && selectedVehicleKey(vehicle) === selectedVehicleKey(vehicleFields));
  const specificationMatch = await getVehicleSpecificationMatch({ ...vehicleFields, libraryEligibility: previousVehicle?.libraryEligibility });
  Object.assign(vehicleFields, { specifications: specificationMatch.specifications, libraryEligibility: specificationMatch.libraryEligibility });
  const libraryRideTypes = specificationMatch.eligibleRideTypes;
  const executiveConfigSnap = await db.collection("platformConfig").doc("rydrExecutive").get();
  const eligibility = evaluateVehicleEligibility({
    make: decoded.make,
    model: decoded.model,
    fuelType: decoded.fuelTypePrimary,
    libraryRideTypes,
    approvedRideTypes: driver.approvedRideTypes,
    vehicle: vehicleFields,
    premiumReview: driver.premiumReview,
    rating: driver.rating,
    executiveConfig: executiveConfigSnap.data() ?? {}
  });

  if (request.data?.addToGarage === true) {
    const vehicle = { ...vehicleFields, plate, class: eligibility.vehicleClass };
    const vehicleId = await addSavedDriverVehicle(auth.uid, vehicle, { eligibleRideTypes: eligibility.rideTypes, vinDecodeStatus: "decoded", vehicleImageStatus: lookup.status });
    return { vehicle, vehicleId, eligibleRideTypes: eligibility.rideTypes, vinDecodeStatus: "decoded", vehicleImageStatus: lookup.status };
  }

  await driverRef.set(
    {
      vehicle: { ...vehicleFields, plate, class: eligibility.vehicleClass },
      vehicleEligibility: {
        ...eligibility,
        matchedVehicleId: lookup.result?.matchedVehicleId ?? null,
        evaluatedAt: FieldValue.serverTimestamp()
      },
      qualifiedRideTypes: eligibility.rideTypes,
      supportedRideTypes: eligibility.rideTypes,
      selectedRideTypes: eligibility.rideTypes,
      rideTypes: eligibility.rideTypes,
      tierRates: mergeDefaultTierRates(driver.tierRates, eligibility.rideTypes),
      vinDecodeStatus: "decoded",
      vehicleImageStatus: lookup.status,
      updatedAt: FieldValue.serverTimestamp()
    },
    { merge: true }
  );

  return { vehicle: { ...vehicleFields, plate, class: eligibility.vehicleClass }, eligibleRideTypes: eligibility.rideTypes, vinDecodeStatus: "decoded", vehicleImageStatus: lookup.status };
});

/**
 * Fallback entry point for the driver app's "Decode Vehicle" flow when VIN
 * decoding fails (NHTSA has no data for the VIN, the VIN is unreadable on
 * the registration, etc.). The driver types in make/model/year (and
 * optionally trim/body style) themselves instead of having them pulled from
 * NHTSA; everything downstream (image matching, eligibility, the written
 * `drivers/{uid}.vehicle` record) is identical to the VIN path, just with
 * `vinDecodeStatus: "manual"` so Mission Control can flag manually-entered
 * vehicles for a quick human review.
 *
 * Request:  { vin?: string, make, model, year, color, trim?, bodyStyle?, driveType?, fuelType? }
 * Response: { vehicle: {...fields written...}, vinDecodeStatus, vehicleImageStatus }
 */
export const submitVehicleManual = onCall(async (request) => {
  const auth = requireAuth(request.auth);
  const data = request.data ?? {};
  const make = typeof data.make === "string" ? data.make.trim() : "";
  const model = typeof data.model === "string" ? data.model.trim() : "";
  const yearNum = Number(data.year);
  const color = data.color;
  const plate = typeof data.plate === "string" ? data.plate.trim().toUpperCase().slice(0, 20) : "";

  if (!make || !model || !Number.isFinite(yearNum) || yearNum < 1980) {
    throw new HttpsError("invalid-argument", "Valid `make`, `model`, and `year` are required.");
  }
  if (!isValidColor(color)) {
    throw new HttpsError("invalid-argument", `A valid \`color\` is required (one of: ${VEHICLE_COLORS.join(", ")}).`);
  }
  if (!plate) throw new HttpsError("invalid-argument", "A valid vehicle plate is required.");

  const trim = typeof data.trim === "string" && data.trim.trim().length > 0 ? data.trim.trim() : null;
  const bodyStyle = asBodyStyle(data.bodyStyle);
  const driveType = typeof data.driveType === "string" && data.driveType.trim().length > 0 ? data.driveType.trim() : null;
  const fuelType = typeof data.fuelType === "string" && data.fuelType.trim().length > 0 ? data.fuelType.trim() : null;
  const vin = typeof data.vin === "string" && data.vin.trim().length > 0 ? data.vin.trim().toUpperCase() : null;

  const driverRef = db.collection("drivers").doc(auth.uid);

  const lookup = await vehicleImageService.getImage({
    make,
    model,
    year: yearNum,
    trim,
    bodyStyle,
    color
  });

  const vehicleFields = {
    vin,
    make,
    model,
    year: yearNum,
    trim,
    bodyStyle,
    driveType,
    fuelType,
    color,
    imagePath: lookup.result?.storagePath ?? null,
    imageUrl: lookup.result?.imageUrl ?? null,
    imageMatchTier: lookup.result?.tier ?? null,
    libraryVehicleId: lookup.result?.matchedVehicleId ?? null,
    libraryMatchedColor: lookup.result?.matchedColor ?? null
  };
  const driverSnap = await driverRef.get();
  const driver = driverSnap.data() ?? {};
  const previousVehicle = [driver.vehicle, ...Object.values(driver.savedVehicles ?? {})].find((vehicle: any) => vehicle && selectedVehicleKey(vehicle) === selectedVehicleKey(vehicleFields));
  const specificationMatch = await getVehicleSpecificationMatch({ ...vehicleFields, libraryEligibility: previousVehicle?.libraryEligibility });
  Object.assign(vehicleFields, { specifications: specificationMatch.specifications, libraryEligibility: specificationMatch.libraryEligibility });
  const libraryRideTypes = specificationMatch.eligibleRideTypes;
  const executiveConfigSnap = await db.collection("platformConfig").doc("rydrExecutive").get();
  const eligibility = evaluateVehicleEligibility({
    make,
    model,
    fuelType,
    libraryRideTypes,
    approvedRideTypes: driver.approvedRideTypes,
    vehicle: vehicleFields,
    premiumReview: driver.premiumReview,
    rating: driver.rating,
    executiveConfig: executiveConfigSnap.data() ?? {}
  });

  if (request.data?.addToGarage === true) {
    const vehicle = { ...vehicleFields, plate, class: eligibility.vehicleClass };
    const vehicleId = await addSavedDriverVehicle(auth.uid, vehicle, { eligibleRideTypes: eligibility.rideTypes, vinDecodeStatus: "manual", vehicleImageStatus: lookup.status });
    return { vehicle, vehicleId, eligibleRideTypes: eligibility.rideTypes, vinDecodeStatus: "manual", vehicleImageStatus: lookup.status };
  }

  await driverRef.set(
    {
      vehicle: { ...vehicleFields, plate, class: eligibility.vehicleClass },
      vehicleEligibility: {
        ...eligibility,
        matchedVehicleId: lookup.result?.matchedVehicleId ?? null,
        evaluatedAt: FieldValue.serverTimestamp()
      },
      qualifiedRideTypes: eligibility.rideTypes,
      supportedRideTypes: eligibility.rideTypes,
      selectedRideTypes: eligibility.rideTypes,
      rideTypes: eligibility.rideTypes,
      tierRates: mergeDefaultTierRates(driver.tierRates, eligibility.rideTypes),
      vinDecodeStatus: "manual",
      vehicleImageStatus: lookup.status,
      updatedAt: FieldValue.serverTimestamp()
    },
    { merge: true }
  );

  return { vehicle: { ...vehicleFields, plate, class: eligibility.vehicleClass }, eligibleRideTypes: eligibility.rideTypes, vinDecodeStatus: "manual", vehicleImageStatus: lookup.status };
});

export const deleteDriverVehicle = onCall(async request => {
  const auth = requireAuth(request.auth);
  const vehicleId = request.data?.vehicleId;
  if (typeof vehicleId !== "string") throw new HttpsError("invalid-argument", "A vehicle identifier is required.");
  await deleteSavedDriverVehicle(auth.uid, vehicleId, request.data?.vin, request.data?.plate);
  return { deleted: true };
});

export { onDriverVehicleHistoryChanged } from "./triggers/driverVehicleHistory";

export { editVehicleLibraryBackground } from "./triggers/vehicleImageEditing";

import {liveWorkspaceHandlers} from "./workspaceFunctions";
export const liveBeta=liveWorkspaceHandlers(exports);
