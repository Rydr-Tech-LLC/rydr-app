import {currentWorkspace} from "./workspaceRuntime";
// Push notification sender service — the single place every Cloud Function
// trigger goes through to deliver a push notification to a rider or driver.
//
// Token storage schema (must match Core/NotificationManager.swift and
// RydrDriver/RydrDriver/Core/DriverNotificationManager.swift exactly):
//   riders/{uid}/notificationTokens/{token}   { fcmToken, enabled, ... }
//   drivers/{uid}/notificationTokens/{token}  { fcmToken, enabled, ... }
//
// The `userInfo`/data payload keys (`type`, `target`, `rideId`, `requestId`,
// `chatId`) must match `NotificationRoute`/`DriverNotificationRoute` on the
// client, which parse exactly those keys out of the notification's data
// payload to route a tap to the right screen.

import type { MulticastMessage } from "firebase-admin/messaging";
import { db, FieldValue, messaging } from "../admin";

export type NotificationAudience = "rider" | "driver";

/** Matches NotificationRoute/DriverNotificationRoute's `type` field on the client. */
export type NotificationType =
  | "newRideRequest"
  | "rideStopRequested"
  | "rideAccepted"
  | "driverArrived"
  | "rideStarted"
  | "rideCompleted"
  | "rideCancelled"
  | "paymentFailed"
  | "paymentPending"
  | "rideMessage"
  | "cashHubOffer"
  | "cashHubMessage"
  | "cashHubUpdate"
  | "scheduledRideUpdate"
  | "supportReply"
  | "driverApprovalDecision"
  | "driverDocumentReminder"
  | "driverScreeningRequired"
  | "rydrBankCode"
  | "rydrBankCompleted"
  | "betaAnnouncement"
  | "promo";

export interface NotificationRouteData {
  type: NotificationType;
  target: string;
  rideId?: string;
  requestId?: string;
  chatId?: string;
}

export interface SendPushArgs {
  notificationId?: string;
  expiresAtMs?: number;
  audience: NotificationAudience;
  uid: string;
  title: string;
  body: string;
  route: NotificationRouteData;
}

function collectionFor(audience: NotificationAudience): string {
  return audience === "rider" ? "riders" : "drivers";
}

/** All non-`type`/`target`/`rideId`/`requestId`/`chatId` keys must be strings —
 * FCM data payloads are string-only on the wire. */
function dataPayload(route: NotificationRouteData): Record<string, string> {
  const data: Record<string, string> = {
    workspace: currentWorkspace(),
    type: route.type,
    target: route.target
  };
  if (route.rideId) data.rideId = route.rideId;
  if (route.requestId) data.requestId = route.requestId;
  if (route.chatId) data.chatId = route.chatId;
  return data;
}

async function writeInboxRecord(args: SendPushArgs): Promise<{ ref: FirebaseFirestore.DocumentReference; shouldSendPush: boolean }> {
  const { audience, uid, title, body, route } = args;
  const inbox = db.collection(collectionFor(audience)).doc(uid).collection("notifications");
  const payload = { workspace: currentWorkspace(), title, body, type: route.type, target: route.target, rideId: route.rideId ?? null, requestId: route.requestId ?? null, chatId: route.chatId ?? null, isRead: false, createdAt: FieldValue.serverTimestamp() };
  if (args.notificationId) {
    const ref = inbox.doc(args.notificationId);
    try { await ref.create({ ...payload, pushStatus: "pending" }); }
    catch (error: any) { if (error.code !== 6 && error.code !== "already-exists") throw error; }
    const existing = (await ref.get()).data() ?? {};
    if (existing.isRead === true || existing.isDismissed === true) { await ref.set({ pushStatus: "acknowledged" }, { merge: true }); return { ref, shouldSendPush: false }; }
    return { ref, shouldSendPush: !["sent", "superseded", "acknowledged"].includes(existing.pushStatus) };
  }
  const ref = await inbox.add(payload);
  return { ref, shouldSendPush: true };
}

/**
 * Sends a push notification to every enabled device token registered for
 * the given rider/driver, and prunes any token FCM reports as
 * unregistered/invalid so dead tokens don't accumulate forever.
 *
 * Never throws — a notification failure must never fail the Firestore
 * write/trigger that caused it. Errors are logged and swallowed.
 */
export async function sendPushToUser(args: SendPushArgs): Promise<void> {
  const { audience, uid, title, body, route } = args;

  let inboxRef: FirebaseFirestore.DocumentReference | undefined;
  try {
    const inbox = await writeInboxRecord(args);
    inboxRef = inbox.ref;
    if (!inbox.shouldSendPush) return;

    const tokensSnap = await db
      .collection(collectionFor(audience))
      .doc(uid)
      .collection("notificationTokens")
      .where("enabled", "==", true)
      .get();

    if (tokensSnap.empty) {
      await inboxRef.set({ pushStatus: "awaiting_device", lastPushAttemptAt: FieldValue.serverTimestamp() }, { merge: true });
      console.log(`[notificationSender] no enabled tokens for ${audience}/${uid} (${route.type})`);
      return;
    }

    const tokens = tokensSnap.docs
      .map((doc) => doc.data().fcmToken as string | undefined)
      .filter((token): token is string => Boolean(token));

    if (tokens.length === 0) return;

    const message: MulticastMessage = {
      tokens,
      notification: { title, body },
      data: dataPayload(route),
      apns: {
        payload: {
          aps: { sound: "default", badge: 1 }
        }
      },
      android: {
        priority: "high"
      }
    };

    if (args.notificationId) message.apns = { ...message.apns, headers: { ...message.apns?.headers, "apns-collapse-id": args.notificationId.slice(0, 64) } };
    if (args.expiresAtMs !== undefined) {
      const remaining = args.expiresAtMs - Date.now();
      if (remaining <= 0) {
        await inboxRef.set({ pushStatus: "superseded" }, { merge: true });
        return;
      }
      message.apns = { ...message.apns, headers: { ...message.apns?.headers, "apns-expiration": String(Math.floor(args.expiresAtMs / 1000)) } };
      message.android = { ...message.android, ttl: remaining };
    }
    const response = await messaging.sendEachForMulticast(message);
    await inboxRef.set({ pushStatus: response.successCount > 0 ? "sent" : "retry_pending", pushAcceptedDevices: response.successCount, pushFailedDevices: response.failureCount, lastPushAttemptAt: FieldValue.serverTimestamp() }, { merge: true });

    const staleTokenDocs: FirebaseFirestore.DocumentReference[] = [];
    response.responses.forEach((result, index) => {
      if (result.success) return;
      const code = result.error?.code;
      if (
        code === "messaging/invalid-registration-token" ||
        code === "messaging/registration-token-not-registered"
      ) {
        staleTokenDocs.push(tokensSnap.docs[index].ref);
      } else {
        console.warn(`[notificationSender] send failed for ${audience}/${uid}:`, code, result.error?.message);
      }
    });

    if (staleTokenDocs.length > 0) {
      const batch = db.batch();
      staleTokenDocs.forEach((ref) => batch.delete(ref));
      await batch.commit();
      console.log(`[notificationSender] pruned ${staleTokenDocs.length} stale token(s) for ${audience}/${uid}`);
    }

    console.log(
      `[notificationSender] sent ${route.type} to ${audience}/${uid}: ${response.successCount}/${tokens.length} succeeded`
    );
  } catch (err) {
    if (inboxRef) await inboxRef.set({ pushStatus: "retry_pending", lastPushAttemptAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => undefined);
    console.error(`[notificationSender] unexpected failure sending ${route.type} to ${audience}/${uid}`, err);
  }
}
