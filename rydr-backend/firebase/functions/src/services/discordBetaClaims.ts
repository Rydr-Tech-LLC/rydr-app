import { createHash } from "node:crypto";
import { FieldValue, type Firestore, type DocumentData } from "firebase-admin/firestore";

export const claimHash = (code: string) => /^[a-f0-9]{32}$/i.test(code.trim())
  ? createHash("sha256").update(code.trim().toLowerCase()).digest("hex") : null;

function eligible(claim: DocumentData | undefined, entry: DocumentData | undefined, hash: string) {
  return claim?.expiresAt?.toMillis() > Date.now() && entry?.status === "approved" &&
    entry.discordClaimHash === hash && (entry.role === "rider" || entry.role === "driver");
}

export async function hasActiveDiscordClaim(db: Firestore, hash: string) {
  const claim = (await db.collection("betaDiscordClaims").doc(hash).get()).data();
  if (typeof claim?.waitlistId !== "string") return false;
  const entry = (await db.collection("betaWaitlist").doc(claim.waitlistId).get()).data();
  return eligible(claim, entry, hash);
}

export async function claimDiscordRole(
  db: Firestore,
  hash: string,
  user: { id: string; username: string },
  grant: (role: "rider" | "driver") => Promise<void>,
  revoke: (role: "rider" | "driver") => Promise<void>,
) {
  const claimRef = db.collection("betaDiscordClaims").doc(hash);
  const reservation = await db.runTransaction(async (transaction) => {
    const claim = (await transaction.get(claimRef)).data();
    if (typeof claim?.waitlistId !== "string") return null;
    const entryRef = db.collection("betaWaitlist").doc(claim.waitlistId);
    const entry = (await transaction.get(entryRef)).data();
    if (!entry || !eligible(claim, entry, hash)) return null;
    if (entry.discordLink?.userId && entry.discordLink.userId !== user.id) return null;

    const role = entry.role as "rider" | "driver";
    const memberRef = db.collection("betaDiscordMembers").doc(`${user.id}_${role}`);
    const member = (await transaction.get(memberRef)).data();
    if (member && member.waitlistId !== entryRef.id) return null;
    transaction.set(memberRef, { waitlistId: entryRef.id });
    transaction.update(entryRef, { discordLink: {
      userId: user.id,
      username: user.username.slice(0, 64),
      role,
      status: entry.discordLink?.status === "assigned" ? "assigned" : "linking",
    } });
    return { entryRef, role };
  });
  if (!reservation) return null;

  const { entryRef, role } = reservation;
  try {
    await grant(role);
  } catch (error) {
    const entry = (await entryRef.get()).data();
    if (entry?.status !== "approved" || entry.role !== role) await revoke(role);
    throw error;
  }
  // Discord's role PUT is idempotent, so the same account can retry an interrupted claim.
  const stillApproved = await db.runTransaction(async (transaction) => {
    const entry = (await transaction.get(entryRef)).data();
    if (entry?.status !== "approved" || entry.role !== role || entry.discordLink?.userId !== user.id) return false;
    transaction.update(entryRef, {
      "discordLink.status": "assigned",
      "discordLink.assignedAt": FieldValue.serverTimestamp(),
    });
    return true;
  });
  if (stillApproved) return role;
  await revoke(role);
  return null;
}
