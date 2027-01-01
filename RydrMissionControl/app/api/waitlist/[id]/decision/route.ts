import { NextRequest, NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { writeAuditLog } from "@/lib/auditLog";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { getMissionControlSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import { discordVerificationUrl, issueDiscordBetaInvite } from "@/lib/discordBetaInvite";
import { notificationService } from "@/src/services/notifications/NotificationService";

type WaitlistDecision = "approved" | "rejected" | "pending";

interface DecisionBody {
  action?: unknown;
  decision?: unknown;
  reason?: unknown;
}

export async function POST(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const session = await getMissionControlSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as DecisionBody | null;
  if (body?.action === "resend-discord") return resendDiscordInvite(params.id, session);
  const decision = cleanDecision(body?.decision);
  const reason = cleanReason(body?.reason);

  if (!decision) {
    return NextResponse.json({ error: "Decision must be approved, rejected, or pending." }, { status: 400 });
  }

  if (session.role === "marketing" && decision !== "approved") {
    return NextResponse.json({ error: "Marketing can only approve pending requests." }, { status: 403 });
  }

  if (decision === "rejected" && !reason) {
    return NextResponse.json({ error: "A rejection reason is required." }, { status: 400 });
  }

  const db = await getWorkspaceDb();
  const waitlistRef = db.collection("betaWaitlist").doc(params.id);
  const connectUrl = decision === "approved" && (await currentWorkspace()) === "live-beta" ? discordVerificationUrl() : null;

  const update: Record<string, unknown> = {
    status: decision,
    reviewedAt: FieldValue.serverTimestamp(),
    reviewedBy: session.uid,
    reviewedByEmail: session.email,
    updatedAt: FieldValue.serverTimestamp()
  };

  if (decision === "approved") {
    update.approvedAt = FieldValue.serverTimestamp();
    update.approvedBy = session.uid;
    update.rejectedAt = FieldValue.delete();
    update.rejectedBy = FieldValue.delete();
    update.rejectionReason = FieldValue.delete();
  } else if (decision === "rejected") {
    update.rejectedAt = FieldValue.serverTimestamp();
    update.rejectedBy = session.uid;
    update.rejectionReason = reason;
    update.approvedAt = FieldValue.delete();
    update.approvedBy = FieldValue.delete();
  } else {
    update.approvedAt = FieldValue.delete();
    update.approvedBy = FieldValue.delete();
    update.rejectedAt = FieldValue.delete();
    update.rejectedBy = FieldValue.delete();
    update.rejectionReason = FieldValue.delete();
  }

  const result = await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(waitlistRef);
    if (!snap.exists) return { outcome: "missing" } as const;

    const data = snap.data() ?? {};
    if (session.role === "marketing" && (data.status ?? "pending") !== "pending") {
      return { outcome: "reviewed" } as const;
    }

    const email = typeof data.email === "string" ? data.email : "";
    const firstName = typeof data.firstName === "string" ? data.firstName : undefined;
    const role = data.role === "driver" || data.role === "rider" ? data.role : undefined;
    const phoneNumber = normalizeE164Phone(data.phoneNumber);

    const alreadyAssigned = data.status === "approved" && data.discordLink?.status === "assigned";
    const invite = connectUrl && email && role && !alreadyAssigned
      ? issueDiscordBetaInvite(db, transaction, params.id, connectUrl) : null;
    transaction.set(waitlistRef, {
      ...update,
      ...(invite ? { discordClaimHash: invite.hash, discordInviteIssuedAt: FieldValue.serverTimestamp() } : {}),
      ...(decision !== "approved" ? { discordClaimHash: FieldValue.delete() } : {}),
      ...(invite && data.status !== "approved" && data.discordLink?.userId
        ? { discordLink: { ...data.discordLink, status: "awaiting" } } : {}),
    }, { merge: true });
    if (role && phoneNumber) {
      const inviteRef = db.collection("betaInvites").doc(role).collection("phones").doc(phoneNumber);
      transaction.set(
        inviteRef,
        {
          role,
          phoneNumber,
          email,
          waitlistId: params.id,
          status: decision,
          ...(decision === "approved" && {
            approvedAt: FieldValue.serverTimestamp(),
            approvedBy: session.uid,
          }),
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    }
    return { outcome: "updated", email, firstName, role, invite } as const;
  });

  if (result.outcome === "missing") {
    return NextResponse.json({ error: "Waitlist application not found." }, { status: 404 });
  }
  if (result.outcome === "reviewed") {
    return NextResponse.json({ error: "This application has already been reviewed. Refresh the waitlist to see its current status." }, { status: 409 });
  }
  const { email, firstName, role, invite } = result;

  let emailStatus: "not_sent" | "sent" | "simulated" | "failed" = "not_sent";
  let emailError: string | undefined;
  let emailProviderId: string | null | undefined;

  if (decision === "approved" && email) {
    const delivery = await notificationService.sendBetaApproval({ to: email, firstName, role, discordClaim: invite ?? undefined });
    emailStatus = delivery.ok ? (delivery.providerMessageId === "simulated-test-email" ? "simulated" : "sent") : "failed";
    emailError = delivery.error;
    emailProviderId = delivery.providerMessageId;

    await waitlistRef.set(
      {
        approvalEmailStatus: emailStatus,
        approvalEmailSentAt: emailStatus === "sent" ? FieldValue.serverTimestamp() : null,
        approvalEmailSimulatedAt: emailStatus === "simulated" ? FieldValue.serverTimestamp() : null,
        approvalEmailError: delivery.ok ? FieldValue.delete() : delivery.error,
        approvalEmailProviderId: delivery.providerMessageId ?? null
      },
      { merge: true }
    );
  }

  await writeAuditLog({
    adminUid: session.uid,
    adminEmail: session.email ?? undefined,
    action: `waitlist_${decision}`,
    targetType: "betaWaitlist",
    targetId: params.id,
    reason
  });

  return NextResponse.json({
    ok: true,
    status: decision,
    emailStatus,
    emailError,
    emailProviderId
  });
}

async function resendDiscordInvite(id: string, session: NonNullable<Awaited<ReturnType<typeof getMissionControlSession>>>) {
  const url = (await currentWorkspace()) === "live-beta" ? discordVerificationUrl() : null;
  if (!url) return NextResponse.json({ error: "Discord verification is unavailable in this workspace." }, { status: 409 });
  const db = await getWorkspaceDb();
  const ref = db.collection("betaWaitlist").doc(id);
  const claim = await db.runTransaction(async (transaction) => {
    const entry = (await transaction.get(ref)).data();
    if (entry?.status !== "approved" || entry.discordLink?.status === "assigned" ||
        typeof entry.email !== "string" || !entry.email || (entry.role !== "rider" && entry.role !== "driver")) return null;
    if (entry.discordInviteIssuedAt?.toMillis() > Date.now() - 60_000) return null;
    const invite = issueDiscordBetaInvite(db, transaction, id, url);
    transaction.update(ref, { discordClaimHash: invite.hash, discordInviteIssuedAt: FieldValue.serverTimestamp() });
    return { invite, email: entry.email as string, role: entry.role as "rider" | "driver" };
  });
  if (!claim) return NextResponse.json({ error: "Send a new link for an approved, unlinked applicant. Wait one minute between sends." }, { status: 409 });

  const delivery = await notificationService.resendDiscordBetaInvite({ to: claim.email, role: claim.role, discordClaim: claim.invite });
  await ref.update({ discordInviteEmailStatus: delivery.ok ? "sent" : "failed" });
  await writeAuditLog({ adminUid: session.uid, adminEmail: session.email ?? undefined, action: "waitlist_discord_invite_resent", targetType: "betaWaitlist", targetId: id });
  return delivery.ok
    ? NextResponse.json({ ok: true })
    : NextResponse.json({ error: "The Discord email could not be sent. Please try again shortly." }, { status: 502 });
}

function cleanDecision(value: unknown): WaitlistDecision | "" {
  return value === "approved" || value === "rejected" || value === "pending" ? value : "";
}

function cleanReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\s+/g, " ");
  return trimmed ? trimmed.slice(0, 500) : undefined;
}

function normalizeE164Phone(value: unknown): string {
  if (typeof value !== "string") return "";
  const digits = value.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  return value.startsWith("+") && digits.length >= 10 ? `+${digits}` : "";
}

export async function DELETE(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const session = await getMissionControlSession();
  if (session?.role !== "admin") {
    return NextResponse.json({ error: "Admin access required." }, { status: session ? 403 : 401 });
  }
  const { id } = await props.params;
  const body = await request.json().catch(() => null);
  if (!id || id.includes("/") || request.headers.get("x-rydr-workspace") !== await currentWorkspace() ||
      !request.headers.get("content-type")?.startsWith("application/json") || !Number.isSafeInteger(body?.revision)) {
    return NextResponse.json({ error: "Invalid deletion request." }, { status: 400 });
  }

  const db = await getWorkspaceDb();
  const application = db.collection("betaWaitlist").doc(id);
  const audit = db.collection("audits").doc();
  const outcome = await db.runTransaction(async tx => {
    const snapshot = await tx.get(application);
    if (!snapshot.exists) return "missing";
    const entry = snapshot.data()!;
    if (entry.status !== "rejected" || snapshot.updateTime?.toMillis() !== body.revision) return "changed";
    const phone = normalizeE164Phone(entry.phoneNumber);
    if (phone && (entry.role === "rider" || entry.role === "driver")) {
      const ref = db.collection("betaInvites").doc(entry.role).collection("phones").doc(phone);
      const invite = (await tx.get(ref)).data();
      if (invite?.waitlistId === id && invite.status === "rejected") tx.delete(ref);
    }
    tx.delete(application);
    tx.create(audit, {
      adminUid: session.uid, action: "Delete rejected waitlist application",
      targetType: "betaWaitlist", targetId: id, createdAt: FieldValue.serverTimestamp()
    });
    return "deleted";
  });
  if (outcome === "missing") return NextResponse.json({ error: "Application no longer exists." }, { status: 404 });
  if (outcome === "changed") return NextResponse.json({ error: "Application changed or is no longer rejected. Refresh the waitlist." }, { status: 409 });
  return NextResponse.json({ deleted: true });
}
