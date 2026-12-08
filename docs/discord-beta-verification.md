# Rydr Live Beta Discord verification

The Live Beta approval email includes **Connect Discord** and a verification code. An approved applicant who is already in the server can enter the same code in the private `/verify` form. Both paths run on Firebase Functions independently of the Mission Control deployment. They check the current approval in the `live-beta` Firestore database and assign the role recorded on the application. Mission Control shows the linked username and offers a resend action for approved entries awaiting verification.

## Production setup

1. Reauthenticate the Firebase CLI for `rydrapp-c7ec1`. In the Discord Developer Portal, obtain the bot token for **Rydr Assistant** (`1524506206113366189`) and store it as the Firebase secret `DISCORD_BETA_BOT_TOKEN`. The bot already has **Manage Roles** and **Create Invite** in Rydr Live Beta, with its role above **Beta Driver** and **Beta Rider**.
2. From `rydr-backend/firebase/functions`, run `node scripts/configure-discord-beta.mjs` with the token injected as `DISCORD_BETA_BOT_TOKEN`. Save the two printed role IDs as Firebase Functions environment variables in `.env.rydrapp-c7ec1`. The script prints role IDs only. Keep the bot token in Secret Manager.
3. From `rydr-backend/firebase`, deploy the Discord functions with `firebase deploy --project rydrapp-c7ec1 --only functions:discordBetaVerification,functions:completeDiscordBetaVerification,functions:revokeDiscordBetaRole`. The HTTP endpoint handles Discord signatures and the applicant OAuth flow. The Firestore triggers finish deferred Discord replies and remove roles after approval is withdrawn.
4. In Discord Developer Portal → **OAuth2**, add `https://us-central1-rydrapp-c7ec1.cloudfunctions.net/discordBetaVerification/callback` to **Redirects**. In **General Information**, set **Interactions Endpoint URL** to `https://us-central1-rydrapp-c7ec1.cloudfunctions.net/discordBetaVerification/interactions`. Use the direct Function URL for cookies and signed interaction bodies. For a different HTTPS origin, set `DISCORD_BETA_FUNCTION_URL` on the HTTP function and use the same base for both Discord settings.
5. Run `node scripts/configure-discord-beta.mjs --register` with the same injected token to register `/verify` in the Rydr server. In channel settings, allow new members to use application commands in the welcome channel.
6. Set Mission Control's `DISCORD_BETA_VERIFICATION_URL` to the same function base URL without `/connect` and deploy Mission Control. Until that variable is set, waitlist emails retain the existing Discord invite. Test approvals continue to simulate email and do not issue Live Beta verification codes.

## Verification

Use two approved Live Beta test entries you control, one for each role. Verify **Connect Discord** for one and `/verify` in the welcome channel for the other. Check that each gets the matching role and that Mission Control shows the linked username. Try a replaced or expired code and withdraw a test approval to verify role removal. The slash command and connection page need Firestore and Discord even when Mission Control is offline.

Set a Firestore TTL policy on `expiresAt` for `betaDiscordClaims`, `betaDiscordOAuth`, and `betaDiscordInteractionJobs` in the `live-beta` database. The service enforces expiration when reading these records, independently of TTL deletion timing.
