import { NextRequest, NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { writeAuditLog } from "@/lib/auditLog";
import { getWorkspaceDb } from "@/lib/firebaseAdmin";
import { getMissionControlSession } from "@/lib/session";
import { notificationService } from "@/src/services/notifications/NotificationService";

type WaitlistDecision = "approved" | "rejected" | "pending";

interface DecisionBody {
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

    transaction.set(waitlistRef, update, { merge: true });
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
    return { outcome: "updated", email, firstName, role } as const;
  });

  if (result.outcome === "missing") {
    return NextResponse.json({ error: "Waitlist application not found." }, { status: 404 });
  }
  if (result.outcome === "reviewed") {
    return NextResponse.json({ error: "This application has already been reviewed. Refresh the waitlist to see its current status." }, { status: 409 });
  }
  const { email, firstName, role } = result;

  let emailStatus: "not_sent" | "sent" | "simulated" | "failed" = "not_sent";
  let emailError: string | undefined;
  let emailProviderId: string | null | undefined;

  if (decision === "approved" && email) {
    const delivery = await notificationService.sendBetaApproval({ to: email, firstName, role });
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
