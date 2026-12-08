import { escapeHtml, genericTemplate, paragraph, primaryButton, type EmailTemplateOutput } from "./genericTemplate";

export interface BetaApprovedTemplateInput {
  firstName?: string;
  role: "rider" | "driver";
  riderTestFlightUrl?: string;
  driverTestFlightUrl?: string;
  discordInviteUrl?: string;
  discordChannelUrl?: string;
  discordClaim?: { code: string; url: string };
}

export function betaApprovedTemplate({
  firstName,
  role,
  riderTestFlightUrl,
  driverTestFlightUrl,
  discordInviteUrl,
  discordChannelUrl,
  discordClaim,
}: BetaApprovedTemplateInput): EmailTemplateOutput {
  const appName = role === "driver" ? "Driver" : "Rider";
  const appUrl = role === "driver" ? driverTestFlightUrl : riderTestFlightUrl;
  const subject = `You’re approved for the Rydr ${appName} Beta`;
  const greeting = firstName?.trim() ? `Hi ${escapeHtml(firstName.trim())},` : "Hi,";
  const buttons = [
    appUrl ? primaryButton(`Download Rydr ${appName}`, appUrl) : "",
    discordClaim ? primaryButton("Connect Discord", discordClaim.url) : "",
    discordInviteUrl ? primaryButton("Join Rydr on Discord", discordInviteUrl) : "",
    discordChannelUrl ? primaryButton("Beta questions & concerns", discordChannelUrl) : ""
  ]
    .filter(Boolean)
    .join("");

  const downloadInstructions = appUrl
    ? `Open the Rydr ${appName} link on your phone, accept the invitation in TestFlight, and tap Install. If you already installed the beta app, open it and sign in.`
    : "Your beta access is approved. We will send the TestFlight download link as soon as it is available.";
  const discordInstructions = discordClaim
    ? `Already in the Rydr Live Beta server? Run /verify in the welcome channel and paste this code into the private form: ${discordClaim.code}. The code is valid for 7 days.`
    : "";

  const html = genericTemplate({
    title: subject,
    previewText: "Your Rydr beta access has been approved.",
    children: `
      <h1 style="margin:0 0 18px;color:#151515;font-size:28px;line-height:1.18;font-weight:900;">Welcome to the Rydr ${appName} Beta</h1>
      ${paragraph(greeting)}
      ${paragraph("Congratulations, your Rydr beta access has been approved. Thank you for helping us improve Rydr before the broader launch.")}
      ${paragraph(downloadInstructions)}
      ${buttons ? `<div style="margin:20px 0 12px;">${buttons}</div>` : ""}
      ${discordInstructions ? paragraph(escapeHtml(discordInstructions)) : ""}
      ${paragraph("Use the same phone number you provided on your beta application. For questions, concerns, or bug reports, join our Discord community, then open the beta support channel. Include your app build and steps to reproduce the issue; never post payment details or verification documents.")}
      ${paragraph("The Rydr Team")}
    `
  });

  const textLinks = [
    appUrl ? `${appName} App: ${appUrl}` : "",
    discordClaim ? `Connect Discord: ${discordClaim.url}` : "",
    discordInviteUrl ? `Join Discord: ${discordInviteUrl}` : "",
    discordChannelUrl ? `Beta questions & concerns: ${discordChannelUrl}` : ""
  ]
    .filter(Boolean)
    .join("\n");

  return {
    subject,
    html,
    text: `${greeting}

Congratulations, your Rydr beta access has been approved. Thank you for helping us improve Rydr before the broader launch.

${downloadInstructions}

${textLinks}

${discordInstructions ? `${discordInstructions}\n\n` : ""}Use the same phone number you provided on your beta application. For questions, concerns, or bug reports, join our Discord community, then open the beta support channel. Include your app build and steps to reproduce the issue; never post payment details or verification documents.

The Rydr Team`
  };
}
