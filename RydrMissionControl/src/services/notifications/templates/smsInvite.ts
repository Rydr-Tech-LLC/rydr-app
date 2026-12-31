import { escapeHtml, genericTemplate, paragraph, primaryButton } from "./genericTemplate";

export function smsInvite(firstName: string, url: string) {
  const subject = "Want text updates for the Rydr Live Beta?";
  const hello = firstName ? `Hi ${firstName},` : "Hi there,";
  const intro = "You're already approved for the Rydr Live Beta starting January 11, 2027. No need to apply again.";
  const options = "Want to hear from us by text? Choose either option or both.";
  const beta = "Beta updates — Launch announcements and reminders.";
  const promo = "Offers and rewards — Ride discounts, driver incentives and RydrBank promotions.";
  const action = "Choose my text preferences";
  const note = "Prefer to skip texts? No action needed. Your approval stays the same. This personal link expires in 14 days.";
  const terms = "Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.";
  const support = "Questions? Email support@rydr-go.com.";
  return {
    subject,
    text: [hello, intro, options, beta, promo, action + "\n" + url, note, terms, support, "Rydr Beta Team"].join("\n\n"),
    html: genericTemplate({ title: subject, eyebrow: "Rydr Live Beta", previewText: "Choose which texts you’d like to receive. Your approval stays the same.",
      children: paragraph(escapeHtml(hello)) + paragraph(intro) + paragraph(options) +
        paragraph("<strong>Beta updates</strong>" + beta.slice(12)) +
        paragraph("<strong>Offers and rewards</strong>" + promo.slice(18)) +
        '<div style="margin-bottom:24px">' + primaryButton(action, url) + '</div>' +
        paragraph(note) + paragraph(terms) + paragraph(support) }),
  };
}
