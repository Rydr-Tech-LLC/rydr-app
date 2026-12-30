import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { welcomeFor, welcomeChoice, rolePanel, selectCommunityRole } from "../services/discordWelcome";
import { onRequest } from "firebase-functions/v2/https";
import { onDocumentCreated, onDocumentUpdated } from "firebase-functions/v2/firestore";
import { getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { deploymentProject } from "../workspaceFunctions";
import { claimDiscordRole, claimHash, hasActiveDiscordClaim } from "../services/discordBetaClaims";

const appId = "1524506206113366189";
const guildId = "1521954500498165840";
const publicKey = createPublicKey({
  key: Buffer.from("302a300506032b6570032100adb1f5a69d7f2134ae3eec17456bfca285a5551dfb243bd0fe060b530c7c36f7", "hex"),
  format: "der", type: "spki",
});
const api = "https://discord.com/api/v10";
const stateCookie = "__Host-rydr-discord";
const otpInput = "verification-code";
const invalidCode = "This code is invalid or expired. Check your approval email or ask Rydr support for a new connection link.";
const unavailable = "Rydr could not verify your access right now. Please try again shortly.";
const timeout = () => AbortSignal.timeout(5000);
const options = { region: "us-central1", maxInstances: 5, timeoutSeconds: 35, secrets: ["DISCORD_BETA_BOT_TOKEN"] };

function liveDb() {
  return getFirestore(getApps().find((app) => app.name === "[DEFAULT]") ?? initializeApp(), "live-beta");
}

function functionUrl() {
  return process.env.DISCORD_BETA_FUNCTION_URL?.replace(/\/+$/, "") ||
    "https://us-central1-rydrapp-c7ec1.cloudfunctions.net/discordBetaVerification";
}

export function validDiscordSignature(body: Buffer, signature: string, timestamp: string) {
  if (!/^[a-f0-9]{128}$/i.test(signature) || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  return verify(null, Buffer.concat([Buffer.from(timestamp), body]), publicKey, Buffer.from(signature, "hex"));
}

async function botRequest(path: string, init: RequestInit) {
  const token = process.env.DISCORD_BETA_BOT_TOKEN;
  if (!token) throw new Error("Bot token is unavailable");
  return fetch(`${api}${path}`, {
    ...init, signal: timeout(),
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
  });
}

async function changeRole(userId: string, role: "rider" | "driver", method: "PUT" | "DELETE") {
  const id = role === "rider" ? process.env.DISCORD_BETA_RIDER_ROLE_ID : process.env.DISCORD_BETA_DRIVER_ROLE_ID;
  if (!id || !/^\d{17,20}$/.test(id) || id === guildId ||
      process.env.DISCORD_BETA_RIDER_ROLE_ID === process.env.DISCORD_BETA_DRIVER_ROLE_ID) {
    throw new Error("Discord beta role is unavailable");
  }
  const response = await botRequest(`/guilds/${guildId}/members/${userId}/roles/${id}`, { method });
  if (!response.ok && !(method === "DELETE" && response.status === 404)) throw new Error("Discord role change failed");
}

async function redeem(hash: string, user: { id: string; username: string }, accessToken?: string) {
  const role = await claimDiscordRole(liveDb(), hash, user, async (approvedRole) => {
    if (accessToken) {
      const response = await botRequest(`/guilds/${guildId}/members/${user.id}`, {
        method: "PUT", body: JSON.stringify({ access_token: accessToken }),
      });
      if (!response.ok) throw new Error("Discord server join failed");
    }
    await changeRole(user.id, approvedRole, "PUT");
  }, (approvedRole) => changeRole(user.id, approvedRole, "DELETE"));
  return role ? `Discord connected. You now have the Beta ${role === "rider" ? "Rider" : "Driver"} role.` : invalidCode;
}

function connectPage(nonce: string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Discord · Rydr Beta</title><main>
<h1>Connect Discord</h1><p>Sign in to Discord to join Rydr Live Beta and get your approved Rider or Driver role.</p>
<form method="post"><label>Verification code <input name="verificationCode" id="claim" pattern="[a-fA-F0-9]{32}" maxlength="32" autocomplete="off" required></label><button>Continue to Discord</button></form>
<script nonce="${nonce}">const code = location.hash.slice(1); if (/^[a-f0-9]{32}$/i.test(code)) document.getElementById('claim').value = code; if (location.hash) history.replaceState(null, '', location.pathname);</script></main></html>`;
}

export const discordBetaVerification = deploymentProject() === "rydr-test-c7ec1" ? undefined : onRequest({ ...options, invoker: "public" }, async (request, response) => {
  response.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
  if (deploymentProject() !== "rydrapp-c7ec1") { response.sendStatus(404); return; }
  const path = request.path.replace(/\/$/, "") || "/";

  try {
    if (path === "/connect" && request.method === "GET") {
      const nonce = randomBytes(16).toString("base64");
      response.set("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
      response.type("html").send(connectPage(nonce));
      return;
    }

    if (path === "/connect" && request.method === "POST") {
      if (request.get("origin") !== new URL(functionUrl()).origin) { response.sendStatus(403); return; }
      const hash = claimHash(typeof request.body?.verificationCode === "string" ? request.body.verificationCode : "");
      if (!hash || !(await hasActiveDiscordClaim(liveDb(), hash))) { response.status(400).type("text").send(invalidCode); return; }
      const state = randomBytes(24).toString("hex");
      const verifier = randomBytes(32).toString("base64url");
      await liveDb().collection("betaDiscordOAuth").doc(state).create({
        hash, verifier, expiresAt: Timestamp.fromMillis(Date.now() + 10 * 60_000),
      });
      response.set("Set-Cookie", `${stateCookie}=${state}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`);
      const params = new URLSearchParams({
        client_id: appId, response_type: "code", redirect_uri: `${functionUrl()}/callback`,
        scope: "identify guilds.join", state, code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      });
      response.redirect(303, `https://discord.com/oauth2/authorize?${params}`);
      return;
    }

    if (path === "/callback" && request.method === "GET") {
      const { code, state } = request.query;
      const matches = typeof state === "string" && /^[a-f0-9]{48}$/.test(state) &&
        request.get("cookie")?.split(/;\s*/).includes(`${stateCookie}=${state}`);
      if (!matches || typeof state !== "string" || typeof code !== "string" || code.length > 256) {
        response.status(400).type("text").send("Start again from your Rydr approval email to connect Discord."); return;
      }
      response.set("Set-Cookie", `${stateCookie}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
      const db = liveDb();
      const stateRef = db.collection("betaDiscordOAuth").doc(state);
      const saved = await db.runTransaction(async (transaction) => {
        const data = (await transaction.get(stateRef)).data();
        if (!data || data.expiresAt.toMillis() < Date.now()) return null;
        transaction.delete(stateRef);
        return data;
      });
      if (!saved) { response.status(400).type("text").send(invalidCode); return; }
      const form = new URLSearchParams({
        client_id: appId, grant_type: "authorization_code", code,
        redirect_uri: `${functionUrl()}/callback`, code_verifier: saved.verifier,
      });
      const tokenResponse = await fetch("https://discord.com/api/oauth2/token", { method: "POST", body: form, signal: timeout() });
      if (!tokenResponse.ok) throw new Error("Discord authorization failed");
      const tokenData = await tokenResponse.json() as { access_token?: unknown } | null;
      const token = tokenData?.access_token;
      if (typeof token !== "string") throw new Error("Discord authorization token is missing");
      const profile = await fetch(`${api}/users/@me`, { headers: { Authorization: `Bearer ${token}` }, signal: timeout() });
      if (!profile.ok) throw new Error("Discord identity unavailable");
      const user = await profile.json();
      if (!validUser(user)) throw new Error("Discord identity is invalid");
      response.type("text").send(await redeem(saved.hash, user, token));
      return;
    }

    if ((path === "/" || path === "/interactions") && request.method === "POST") {
      if (!validDiscordSignature(request.rawBody, request.get("x-signature-ed25519") ?? "", request.get("x-signature-timestamp") ?? "")) {
        response.sendStatus(401); return;
      }
      const event = request.body;
      if (event.type === 1) { response.json({ type: 1 }); return; }
      if (event.application_id !== appId || event.guild_id !== guildId || !validUser(event.member?.user)) {
        response.sendStatus(403); return;
      }
      const choice = event.type === 3 ? welcomeChoice(event.data?.custom_id, event.member.user.id) : null;
      if (event.type === 3 && !choice) {
        response.json({ type: 4, data: { flags: 64, content: "Please use your own welcome buttons or the pinned role menu." } });
        return;
      }
      if (event.type === 2 && event.data?.name === "verify") {
        response.json({ type: 9, data: { custom_id: "rydr-beta-verify", title: "Verify Rydr beta access", components: [{
          type: 18, label: "Code from your approval email", component: {
            type: 4, custom_id: otpInput, style: 1, min_length: 32, max_length: 32, required: true,
          },
        }] } });
        return;
      }
      if ((choice || (event.type === 5 && event.data?.custom_id === "rydr-beta-verify")) &&
          typeof event.token === "string" && /^\d{17,20}$/.test(event.id)) {
        let hash: string | null = null;
        if (!choice) {
          const input = event.data.components?.find((item: { component?: { custom_id?: string } }) => item.component?.custom_id === otpInput)?.component;
          hash = claimHash(typeof input?.value === "string" ? input.value : "");
          if (!hash) { response.json({ type: 4, data: { flags: 64, content: invalidCode } }); return; }
        }
        try {
          await liveDb().collection("betaDiscordInteractionJobs").doc(event.id).create({
            hash, choice, user: { id: event.member.user.id, username: event.member.user.username }, interactionToken: event.token,
            expiresAt: Timestamp.fromMillis(Number(request.get("x-signature-timestamp")) * 1000 + 14 * 60_000),
          });
        } catch (error) {
          if ((error as { code?: number }).code !== 6) throw error;
        }
        response.json({ type: 5, data: { flags: 64 } });
        return;
      }
      response.json({ type: 4, data: { flags: 64, content: "Use /verify to connect your Rydr beta access." } });
      return;
    }
    response.sendStatus(404);
  } catch {
    console.warn("Discord beta verification request failed", { path: path === "/connect" || path === "/callback" ? path : "/interactions" });
    if (!response.headersSent) response.status(503).type("text").send(unavailable);
  }
});

export const completeDiscordBetaVerification = deploymentProject() === "rydr-test-c7ec1" ? undefined : onDocumentCreated({
  ...options, database: "live-beta", document: "betaDiscordInteractionJobs/{id}", retry: true,
}, async (event) => {
  if (deploymentProject() !== "rydrapp-c7ec1" || !event.data) return;
  const ref = event.data.ref;
  const job = (await ref.get()).data();
  if (!job?.interactionToken) return;
  if (job.expiresAt.toMillis() < Date.now()) {
    await ref.update({ interactionToken: FieldValue.delete() });
    return;
  }
  let message = unavailable;
  try {
    if (job.choice === "rider" || job.choice === "driver") {
      message = await selectCommunityRole(job.choice, (role, method) => changeRole(job.user.id, role, method));
    } else {
      message = await redeem(job.hash, job.user);
    }
  } catch {
    console.warn("Discord role assignment was unavailable");
    message = "We couldn't update your Discord role. Please try again or contact a moderator.";
  }
  const reply = await fetch(`${api}/webhooks/${appId}/${encodeURIComponent(job.interactionToken)}/messages/@original`, {
    method: "PATCH", signal: timeout(), headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }),
  });
  if (!reply.ok) throw new Error(`Discord verification reply failed (${reply.status})`);
  await ref.update({ interactionToken: FieldValue.delete() });
});

export const revokeDiscordBetaRole = deploymentProject() === "rydr-test-c7ec1" ? undefined : onDocumentUpdated({
  ...options, database: "live-beta", document: "betaWaitlist/{id}", retry: true,
}, async (event) => {
  if (deploymentProject() !== "rydrapp-c7ec1" || !event.data) return;
  if (event.data.before.get("status") !== "approved" || event.data.after.get("status") === "approved") return;
  const ref = event.data.after.ref;
  const entry = (await ref.get()).data();
  const link = entry?.discordLink;
  if (!entry || entry.status === "approved" || !/^\d{17,20}$/.test(link?.userId ?? "") ||
      (link.role !== "rider" && link.role !== "driver")) return;
  // Community roles are independent of app access. Only retire the old application link.
  await liveDb().runTransaction(async (transaction) => {
    const latest = (await transaction.get(ref)).data();
    if (latest?.status === "approved") return;
    if (latest?.discordLink?.userId === link.userId) transaction.update(ref, { "discordLink.status": "revoked" });
  });
});

function validUser(user: unknown): user is { id: string; username: string } {
  const fields = user as { id?: unknown; username?: unknown; bot?: unknown } | null | undefined;
  return typeof fields?.id === "string" && /^\d{17,20}$/.test(fields.id) &&
    typeof fields.username === "string" && fields.bot !== true;
}

// Read Discord's native join notices without maintaining a Gateway connection.
export const welcomeDiscordMembers = deploymentProject() === "rydr-test-c7ec1" ? undefined : onSchedule({
  ...options, schedule: "* * * * *", maxInstances: 1, concurrency: 1,
}, async () => {
  if (deploymentProject() !== "rydrapp-c7ec1") return;
  const guild = await botRequest(`/guilds/${guildId}`, {});
  if (!guild.ok) throw new Error(`Discord guild lookup failed (${guild.status})`);
  const { system_channel_id: channel, system_channel_flags: flags } = await guild.json() as { system_channel_id: string | null; system_channel_flags: number };
  if (!channel) throw new Error("Enable member join notices in the Discord system channel");
  const cursor = liveDb().collection("betaDiscordWelcome").doc(channel);
  const saved = await cursor.get();
  const path = `/channels/${channel}/messages`;
  let panelId = saved.data()?.panelId;
  let pinnedAlready = saved.data()?.pinned;
  if (panelId && Date.now() - (saved.data()?.checkedAt ?? 0) > 3600000) {
    const existing = await botRequest(`${path}/${panelId}`, {});
    if (existing.status === 404) panelId = null;
    else if (existing.ok) {
      pinnedAlready = (await existing.json() as { pinned: boolean }).pinned;
      await cursor.update({ pinned: pinnedAlready, checkedAt: Date.now() });
    }
  }
  if (!panelId) {
    const posted = await botRequest(path, {
      method: "POST", body: JSON.stringify({ ...rolePanel, nonce: `menu-${channel}`, enforce_nonce: true }),
    });
    if (!posted.ok) throw new Error(`Discord role menu failed (${posted.status})`);
    panelId = (await posted.json() as { id: string }).id;
    pinnedAlready = false;
    await cursor.set({ panelId, after: saved.data()?.after ?? panelId, pinned: false, checkedAt: Date.now() });
  }
  if (!pinnedAlready) {
    const pinned = await botRequest(`${path}/pins/${panelId}`, { method: "PUT" });
    if (pinned.ok) await cursor.update({ pinned: true });
    else if (pinned.status === 404) await cursor.update({ panelId: FieldValue.delete() });
    else console.warn("Could not pin Discord role menu", pinned.status);
  }
  if (flags & 1) throw new Error("Enable Discord member join notices");
  if (!saved.data()?.after) return;

  const response = await botRequest(`${path}?limit=100&after=${saved.get("after")}`, {});
  if (!response.ok) throw new Error(`Discord join lookup failed (${response.status})`);
  const messages = await response.json() as Parameters<typeof welcomeFor>[0][];
  messages.sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
  for (const message of messages) {
    const greeting = welcomeFor(message);
    if (!greeting) continue;
    const sent = await botRequest(path, { method: "POST", body: JSON.stringify(greeting) });
    if (!sent.ok) throw new Error(`Discord welcome failed (${sent.status})`);
    await cursor.update({ after: message.id });
  }
  if (messages.length) await cursor.update({ after: messages[messages.length - 1].id });
});
