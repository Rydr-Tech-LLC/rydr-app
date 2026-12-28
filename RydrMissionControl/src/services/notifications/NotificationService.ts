import "server-only";

import { emailService, type EmailService, type SendEmailResult } from "./EmailService";
import { betaApprovedTemplate } from "./templates/betaApproved";
import { escapeHtml, genericTemplate, paragraph, primaryButton } from "./templates/genericTemplate";
import { waitlistConfirmationTemplate } from "./templates/waitlistConfirmation";

export interface NotificationResult {
  ok: boolean;
  providerMessageId?: string | null;
  error?: string;
}

export interface WaitlistConfirmationInput {
  to: string;
  firstName?: string;
}

export interface WaitlistInternalAlertInput {
  applicationId: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  role: "rider" | "driver";
  source: string;
  created: boolean;
}

export interface BetaApprovalInput {
  to: string;
  firstName?: string;
  role: "rider" | "driver";
  discordClaim?: { code: string; url: string };
}

export interface GenericEmailInput {
  headers?: Record<string, string>;
  idempotencyKey?: string;
  replyTo?: string;
  from?: string;
  to: string | string[];
  bcc?: string | string[];
  subject: string;
  title?: string;
  body: string;
  text?: string;
  eyebrow?: string;
}

export class NotificationService {
  constructor(private readonly email: EmailService = emailService) {}

  async sendWaitlistConfirmation(input: WaitlistConfirmationInput): Promise<NotificationResult> {
    const template = waitlistConfirmationTemplate({ firstName: input.firstName });
    return this.toNotificationResult(
      await this.email.sendEmail({
        to: input.to,
        subject: template.subject,
        html: template.html,
        text: template.text
      })
    );
  }

  async sendWaitlistInternalAlert(input: WaitlistInternalAlertInput): Promise<NotificationResult> {
    if (input.created) {
      const subject = `New Rydr ${input.role} waitlist signup`;
      const message = `A new ${input.role} joined the Rydr beta waitlist. Review the application in Mission Control.`;
      const url = "https://rydr-app-missioncontrol.vercel.app/workspaces/live-beta/waitlist";
      return this.toNotificationResult(await this.email.sendEmail({
        to: ["khris.nunnally@rydr-go.com", "support@rydr-go.com", "marketing@rydr-go.com"],
        idempotencyKey: `waitlist-new/${input.applicationId}`,
        subject,
        html: genericTemplate({
          title: subject,
          previewText: message,
          eyebrow: "Mission Control",
          children: paragraph(message) + primaryButton("Review waitlist", url)
        }),
        text: `${message}\n\n${url}`
      }));
    }

    const recipient = waitlistInternalRecipient();
    if (!recipient) {
      return { ok: false, error: "Waitlist internal notification recipient is not configured." };
    }

    const fullName = `${input.firstName} ${input.lastName}`.trim();
    const subject = `Updated Rydr beta waitlist signup: ${fullName}`;
    const details = [
      ["Name", fullName],
      ["Email", input.email],
      ["Phone", input.phoneNumber],
      ["Role", input.role],
      ["Source", input.source],
      ["Application ID", input.applicationId]
    ];

    const rows = details
      .map(
        ([label, value]) => `
          <tr>
            <td style="padding:10px 14px;color:#6b7280;font-size:13px;font-weight:800;text-transform:uppercase;border-bottom:1px solid #edf0f4;">${escapeHtml(label)}</td>
            <td style="padding:10px 14px;color:#111827;font-size:15px;border-bottom:1px solid #edf0f4;">${escapeHtml(value)}</td>
          </tr>`
      )
      .join("");

    const html = genericTemplate({
      title: subject,
      previewText: `${fullName} joined the ${input.role} beta waitlist.`,
      eyebrow: "Mission Control",
      children: `
        <h1 style="margin:0 0 18px;color:#151515;font-size:28px;line-height:1.18;font-weight:900;">${escapeHtml(subject)}</h1>
        ${paragraph("A beta waitlist request was submitted from the Rydr website. Review the application in Mission Control before approving access.")}
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border:1px solid #e5e7eb;border-radius:10px;border-collapse:separate;border-spacing:0;overflow:hidden;">
          ${rows}
        </table>
      `
    });

    const text = [
      subject,
      "",
      "A beta waitlist request was submitted from the Rydr website.",
      "",
      ...details.map(([label, value]) => `${label}: ${value}`)
    ].join("\n");

    return this.toNotificationResult(
      await this.email.sendEmail({
        to: recipient,
        subject,
        html,
        text,
        replyTo: input.email
      })
    );
  }

  async sendBetaApproval(input: BetaApprovalInput): Promise<NotificationResult> {
    const template = betaApprovedTemplate({
      firstName: input.firstName,
      role: input.role,
      riderTestFlightUrl: optionalEnv("TESTFLIGHT_RIDER_URL") ?? "https://testflight.apple.com/join/m7YMYqCn",
      driverTestFlightUrl: optionalEnv("TESTFLIGHT_DRIVER_URL") ?? "https://testflight.apple.com/join/vGTnKeBV",
      discordClaim: input.discordClaim,
      discordInviteUrl: "https://discord.gg/nhFwpADkD7",
      discordChannelUrl: "https://discord.com/channels/1521954500498165840/1530594332778954923"
    });

    return this.toNotificationResult(
      await this.email.sendEmail({
        to: input.to,
        subject: template.subject,
        html: template.html,
        text: template.text
      })
    );
  }

  async resendDiscordBetaInvite(input: BetaApprovalInput & { discordClaim: NonNullable<BetaApprovalInput["discordClaim"]> }): Promise<NotificationResult> {
    const subject = "Connect Discord to your Rydr beta access";
    const { url, code } = input.discordClaim;
    const instructions = "Already on the Rydr Live Beta Discord? Open the welcome channel, enter /verify, and paste your code into the private form.";
    return this.toNotificationResult(await this.email.sendEmail({
      to: input.to,
      subject,
      html: genericTemplate({
        title: subject,
        children: `${paragraph("Connect your Discord account to get access to your Rydr beta channels.")}${primaryButton("Connect Discord", url)}${paragraph(instructions)}${paragraph(`Verification code: ${escapeHtml(code)}`)}`,
      }),
      text: `Connect Discord: ${url}\n\n${instructions}\n\nVerification code: ${code}`,
    }));
  }

  async sendGenericEmail(input: GenericEmailInput): Promise<NotificationResult> {
    const safeBody = input.body
      .split(/\n{2,}/)
      .map((block) => block.trim())
      .filter(Boolean)
      .map((block) => paragraph(escapeHtml(block).replaceAll("\n", "<br>")))
      .join("");
    const html = genericTemplate({
      title: input.title ?? input.subject,
      previewText: input.subject,
      eyebrow: input.eyebrow,
      children: `
        <h1 style="margin:0 0 18px;color:#151515;font-size:28px;line-height:1.18;font-weight:900;">${escapeHtml(input.title ?? input.subject)}</h1>
        ${safeBody}
      `
    });

    return this.toNotificationResult(
      await this.email.sendEmail({
        from: input.from,
        idempotencyKey: input.idempotencyKey,
        replyTo: input.replyTo,
        headers: input.headers,
        to: input.to,
        bcc: input.bcc,
        subject: input.subject,
        html,
        text: input.text ?? input.body
      })
    );
  }

  private toNotificationResult(result: SendEmailResult): NotificationResult {
    if (result.ok) {
      return { ok: true, providerMessageId: result.id };
    }
    return { ok: false, error: result.error };
  }
}

function optionalEnv(name: "TESTFLIGHT_RIDER_URL" | "TESTFLIGHT_DRIVER_URL"): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function waitlistInternalRecipient(): string {
  return process.env.WAITLIST_INTERNAL_NOTIFY_EMAIL?.trim() || "support@rydr-go.com";
}

export const notificationService = new NotificationService();
