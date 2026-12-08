import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { Firestore, Transaction } from "firebase-admin/firestore";

export function discordVerificationUrl(): URL | null {
  try {
    const url = new URL(process.env.DISCORD_BETA_VERIFICATION_URL ?? "");
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

export function issueDiscordBetaInvite(db: Firestore, transaction: Transaction, waitlistId: string, baseUrl: URL) {
  const code = randomBytes(16).toString("hex");
  const hash = createHash("sha256").update(code).digest("hex");
  transaction.create(db.collection("betaDiscordClaims").doc(hash), {
    waitlistId,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
  const url = new URL(`${baseUrl.toString().replace(/\/$/, "")}/connect`);
  url.hash = code;
  return { code, hash, url: url.toString() };
}
