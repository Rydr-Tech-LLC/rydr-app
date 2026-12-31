# Mission Control notifications

`/workspaces/live-beta/notifications` is available to admin and marketing staff. Notifications uses the existing central control database and push service, preserving registered devices and saved campaigns. Test-workspace access redirects to Live Beta and the API rejects Test-workspace delivery requests. The page supports Send now (queued for the next minute), scheduled announcements, a six-message Live Beta preset, cancellation, and delivery history. Existing iOS push registration is used; no iOS sources are changed by this feature.

## January 2027 beta

| Announcement | America/New_York | UTC | Audiences |
| --- | --- | --- | --- |
| Five days | January 6, 9 AM | 14:00Z | Rider and driver |
| Three days | January 8, 9 AM | 14:00Z | Rider and driver |
| Launch | January 11, 2027, 9 AM | 14:00Z | Rider: take your first ride; driver: go online |

The preset is idempotent: its six fixed document IDs are created only if absent. Existing completed or cancelled announcements are never reset. Preset creation does not enable ride service or change approval status.

## Backend

The `dispatchNotificationCampaigns` scheduled function polls every minute. Campaigns live in `notificationCampaigns` and are writable only through the authenticated Admin SDK (the default Firestore rules deny client access). Deploy the composite `status` / `sendAt` index from `firestore.indexes.json` before relying on delivery.

Each invocation processes up to ten campaigns, fifty accounts each. A six-minute lease prevents overlapping batches. Stable `messageId` values use the existing notification sender's inbox deduplication; cursor updates and counts are atomic. Cancellation wins over in-flight completion, but a batch already sending can finish. Announcements more than six hours late expire instead of delivering stale countdown copy. Deleted, disabled, suspended and rejected accounts are excluded. Enabled device tokens determine phone push eligibility. The shared sender records no-token, sent, partial and failed results. Provider acceptance does not prove delivery or reading. An unknown result after an interrupted attempt is not blindly resent, to avoid duplicate pushes.

A successful scheduler query updates `notificationSystem/scheduler.lastRunAt`. Mission Control warns if that heartbeat is absent or older than five minutes. Saving a campaign alone is not evidence the backend is active.

## Rollout and verification

1. Build Cloud Functions, then deploy only `functions:dispatchNotificationCampaigns` and `firestore:indexes` to the existing Firebase project. Do not deploy unrelated functions or security rules as part of this change.
2. Deploy the existing `rydr-app-missioncontrol` Vercel project (root directory `RydrMissionControl`).
3. Verify the heartbeat and create the beta preset from Notifications, or provision the same preset through the authenticated Admin SDK.
4. On an actual installed TestFlight rider and driver build, verify notification permission, a registered FCM token, and receipt of a targeted test notification before broad sends. Local Swift source alone does not prove the installed build has push enabled or that production APNs credentials work.

Checks: `npm run build` in Cloud Functions; `node --test test/notificationCampaigns.test.cjs test/notifications.test.cjs`; TypeScript checks in Mission Control; `node --test scripts/notificationCampaigns.test.cjs`.

## Manual SMS via Twilio

Live Beta admin and marketing staff open Notifications → Text messages (SMS). Configure TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_PHONE_NUMBER (registered toll-free number in +1 format) in Mission Control's server-side production environment. Redeploy after changing secrets. Keep the sender consistent and enable Twilio STOP handling. Verify the sender and any required US registration in Twilio before use.

The optional beta-sms-v1 checkbox covers beta approval, launch announcements and reminders on the four website waitlist forms. Its wording is versioned in the website source. Only pending and approved applications with a matching opted-in phone are selectable. Older approvals are unchanged. Do not infer consent from registration. An opt-out recorded as smsOptOut or smsOptOutAt excludes the contact. Twilio also blocks opted-out destinations for the sender and error 21610 is counted as blocked.

Review the entire selection before confirming. The SMS tab deduplicates phone numbers and submits batches of up to 50. Keep the tab open until all batches finish. The admin API stores an audit record and SMS submission history in live-beta (smsAnnouncements). An interrupted batch can have incomplete results. Check Twilio logs before retrying. Accepted counts are API acknowledgments, not delivery receipts. The push scheduler and approval emails do not send texts.

The SMS tab checks Twilio for the exact sending number and current toll-free registration. Refresh status after approval. Each send rechecks approval server-side and fails closed if Twilio cannot confirm it. A Messaging Service SID alone cannot identify a verified sender.

Use All roles and All statuses for the entire eligible list. Search matches names or formatted phone digits and retains prior selections. Full numbers are available to authorized staff for search but masked in the list. Select all adds the current matches.

Promotion uses separate promo-sms-v1 consent and checks for MARKETING in the approved Twilio registration. The selected active offer supplies the audience, title, optional code and expiration. Beta-only offers require approved applications. New-user and account-specific offers are excluded because the waitlist alone cannot verify account eligibility. Use the extra message to explain applicable restrictions. Sending an announcement does not issue a reward or change redemption rules.

### SMS inbox

Live Beta admin and marketing staff can open Text messages (SMS) → Inbox to read messages addressed to the configured Twilio number. While the SMS tab is visible, it checks every 30 seconds. The badge counts unread replies among loaded messages. Expand a reply to mark it read or unread. Delete asks for confirmation and hides the reply from the shared inbox while retaining the original in Twilio. Changes apply to all staff. Firestore stores only message IDs, state, staff IDs and timestamps for these actions. The most recent 100 inbound messages load first. Load earlier replies to see older conversations. Each incoming text has its own expandable row. Opening one retrieves up to 100 recent outbound texts for that number to find the preceding message. The view uses Twilio's message history, does not copy reply bodies into Firestore, and does not send automatic replies or interpret a reply as consent. Media attachments are not downloaded.

## Reusing a completed SMS

Recent SMS sends opens an editable draft. Resend selects previously accepted and failed numbers that still qualify. Resend failed only selects confirmed failures at submission time. Neither option preselects blocked, unknown or missing results. Review the recipients before confirming a new send. Clear selection to choose a different audience. A promotion must still be active and reproduce the original message.

## Direct SMS replies

Expand a message in Inbox and choose Reply. Review the recipient and complete text, then select Send reply. Use this for the sender’s question only. The server verifies the inbound ID among the last 100 incoming messages from that number, checks Twilio readiness, opt-out keywords and the shared suppression list, and records the staff action. A successful submission marks the incoming message read. Acceptance does not confirm delivery. Check Twilio for uncertain outcomes. Direct replies do not change campaign consent or appear in the campaign resend list.
