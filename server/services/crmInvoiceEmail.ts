import type { CrmInvoice, CrmInvoiceLineItem, CrmUser } from "@shared/schema";
import { ONLINE_ACH_ENABLED, ONLINE_PAYMENTS_ENABLED } from "@shared/online-payments";
import { surchargeFor, surchargeLabel } from "@shared/payment-fees";
import { crmInvoices, crmUsers } from "@shared/schema";
import { db } from "../db";
import { eq, isNotNull } from "drizzle-orm";
import { storage } from "../storage";
import { sendEmail as sendViaGmail, isGmailOAuthConfigured } from "./gmailService";

const brandDefaults = {
  name: "Giesbrecht HVAC",
  color: "#711419",
  logoUrl: "https://images.squarespace-cdn.com/content/v1/65b2790c0b83175df7337294/93a31506-d2ae-4e07-958b-c86d0c49f7cd/GHVAC-icons.png?format=200w",
};

const EMAIL_TEMPLATE_DEFAULTS = {
  subject: "Your Invoice from {brand_name} - {invoice_number}",
  intro: "Please find your invoice details below. Thank you for your business.",
  signature: "Thank you for choosing {brand_name}. We appreciate your business!",
};

async function getEmailTemplate(key: string, defaultValue: string): Promise<string> {
  const setting = await storage.getSetting(key);
  return setting?.value || defaultValue;
}

function replacePlaceholders(template: string, data: Record<string, string>): string {
  let result = template;
  for (const [key, value] of Object.entries(data)) {
    // Case-insensitive replacement to handle any casing of placeholders
    result = result.replace(new RegExp(`\\{${key}\\}`, 'gi'), value);
  }
  return result;
}

function asCurrency(v: string | number, locale = "en-US", currency = "USD") {
  const n = typeof v === "string" ? Number(v.replace(/[^0-9.-]/g, "")) : Number(v);
  if (Number.isNaN(n)) return String(v);
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(n);
}

function formatDate(d?: string | Date | null) {
  const date = d ? new Date(d) : new Date();
  try {
    return new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(date);
  } catch {
    return date.toDateString();
  }
}

function esc(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// For text the office typed (the note, the intro and signature templates):
// escaped, with the line breaks they pressed Enter for kept as line breaks.
function escLines(s: string | null | undefined): string {
  return esc(s).replace(/\r?\n/g, "<br />");
}

export interface CrmInvoiceEmailResult {
  success: boolean;
  error?: string;
  messageId?: string;
  htmlContent?: string;
  textContent?: string;
  fromEmail?: string;
  replyToEmail?: string;
  subject?: string;
  paymentLinkUrl?: string;
}

// Ensure invoice has a viewToken for short URLs
async function ensureViewToken(invoice: CrmInvoice): Promise<string> {
  if (invoice.viewToken) {
    return invoice.viewToken;
  }
  const { nanoid } = await import("nanoid");
  const viewToken = nanoid(8);
  await db.update(crmInvoices)
    .set({ viewToken, updatedAt: new Date() })
    .where(eq(crmInvoices.id, invoice.id));
  return viewToken;
}

// The email's Pay button goes to OUR invoice page, not straight to Stripe:
// the page is where the customer picks bank transfer (free) vs card (+3%
// convenience fee) and the right Stripe link is generated on demand.
async function generatePaymentLink(invoice: CrmInvoice): Promise<string | null> {
  try {
    const balanceDue = parseFloat(invoice.balanceDue?.toString() || invoice.total?.toString() || "0");
    if (balanceDue <= 0) {
      return null; // No balance due, no payment link needed
    }
    const viewToken = await ensureViewToken(invoice);
    const host = process.env.REPLIT_DOMAINS?.split(",")[0] || "www.ghvac.app";
    return `https://${host}/i/${viewToken}`;
  } catch (error) {
    console.error("Error generating payment link for invoice:", error);
    return null;
  }
}

export interface CrmInvoiceEmailOptions {
  /** CRM user id of whoever hit Send — their linked Gmail is used when connected. */
  senderUserId?: string;
  senderEmail?: string;
  senderName?: string;
  replyToEmail?: string;
  isManual?: boolean;
}

/** Invoices go out through a CRM-linked Gmail account (no third-party
 *  sender): the sending user's own connection when they have one, otherwise
 *  any connected account — owner/admin first — so automated sends (agreement
 *  renewals) work too. */
export async function pickGmailSender(preferredUserId?: string, preferredEmail?: string): Promise<CrmUser | null> {
  if (!isGmailOAuthConfigured()) return null;
  const connected = await db.select().from(crmUsers).where(isNotNull(crmUsers.gmailRefreshTokenEnc));
  if (connected.length === 0) return null;
  const byId = preferredUserId ? connected.find((u) => u.id === preferredUserId) : undefined;
  if (byId) return byId;
  const byEmail = preferredEmail
    ? connected.find((u) => (u.email || "").toLowerCase() === preferredEmail.toLowerCase())
    : undefined;
  if (byEmail) return byEmail;
  const rank = (r: string | null) => (r === "owner" ? 0 : r === "admin" ? 1 : 2);
  return [...connected].sort((a, b) => rank(a.role) - rank(b.role))[0];
}

/** A job billed in stages: only what the office has asked for is due. */
export interface StageDue {
  dueNowCents: number;
  dueLabel: string | null;
  remainingCents: number;
}

export async function stageDueFor(invoice: CrmInvoice): Promise<StageDue | null> {
  if (!(invoice as any).progressBilling) return null;
  try {
    const { getInvoiceProgress } = await import("../payments/progress");
    const progress = await getInvoiceProgress(invoice);
    return progress
      ? { dueNowCents: progress.dueNowCents, dueLabel: progress.dueLabel, remainingCents: progress.remainingCents }
      : null;
  } catch (err) {
    console.error("[CRM Invoice Email] Could not read the payment schedule:", err);
    return null;
  }
}

export async function sendCrmInvoiceEmail(
  invoice: CrmInvoice,
  lineItems: CrmInvoiceLineItem[],
  recipientEmail: string,
  customerName: string,
  personalMessage?: string,
  sentBy?: string,
  options?: CrmInvoiceEmailOptions
): Promise<CrmInvoiceEmailResult> {
  if (!options?.isManual) {
    const emailSetting = await storage.getSetting("automated_email_enabled");
    if (emailSetting && emailSetting.value === "false") {
      console.log("[CRM Invoice Email] Automated emails are disabled (skipped for manual sends)");
      return { success: false, error: "Automated emails are disabled" };
    }
  }

  const brandName = brandDefaults.name;

  const sender = await pickGmailSender(options?.senderUserId, options?.senderEmail);
  if (!sender) {
    console.error("[CRM Invoice Email] No linked Gmail account available to send from");
    return {
      success: false,
      error: "No linked Gmail account — connect one under CRM → Mail, then try again.",
    };
  }

  const standardFromEmail = sender.gmailAddress || sender.email;
  const replyToEmail = options?.replyToEmail;

  console.log("[CRM Invoice Email] Sending via Gmail FROM:", standardFromEmail, "TO:", recipientEmail);

  // Generate payment link for invoices with balance due
  let paymentLinkUrl: string | null = null;
  try {
    paymentLinkUrl = await generatePaymentLink(invoice);
    if (paymentLinkUrl) {
      console.log("[CRM Invoice Email] Payment link generated:", paymentLinkUrl);
    }
  } catch (paymentLinkError) {
    console.error("[CRM Invoice Email] Failed to generate payment link, continuing without it:", paymentLinkError);
  }
  
  // Fetch email templates
  const subjectTemplate = await getEmailTemplate("email_template_invoice_subject", EMAIL_TEMPLATE_DEFAULTS.subject);
  const introTemplate = await getEmailTemplate("email_template_invoice_intro", EMAIL_TEMPLATE_DEFAULTS.intro);
  const signatureTemplate = await getEmailTemplate("email_template_invoice_signature", EMAIL_TEMPLATE_DEFAULTS.signature);
  
  // Calculate balance due for placeholder replacement. On a job billed in
  // stages "what you owe" is what has been requested, not the whole job.
  const stageDue = await stageDueFor(invoice);
  const balanceDue = stageDue ? stageDue.dueNowCents / 100 : parseFloat(invoice.balanceDue || invoice.total || "0");
  const dueDateFormatted = invoice.dueDate ? formatDate(invoice.dueDate) : "";
  
  // Prepare placeholder data
  const placeholderData: Record<string, string> = {
    brand_name: brandName,
    invoice_number: invoice.invoiceNumber || "",
    customer_name: customerName,
    balance_due: asCurrency(balanceDue),
    due_date: dueDateFormatted,
  };
  
  // Replace placeholders in templates
  const subject = replacePlaceholders(subjectTemplate, placeholderData);
  const introText = replacePlaceholders(introTemplate, placeholderData);
  const signatureText = replacePlaceholders(signatureTemplate, placeholderData);
  
  const html = buildHtmlBody(invoice, lineItems, customerName, personalMessage, sentBy, paymentLinkUrl, introText, signatureText, stageDue);
  const text = buildTextBody(invoice, lineItems, customerName, personalMessage, sentBy, paymentLinkUrl, introText, signatureText, stageDue);

  try {
    const { gmailThreadId } = await sendViaGmail(sender, {
      to: [recipientEmail],
      subject,
      html,
      text,
    });

    console.log("CRM Invoice email sent via Gmail, thread:", gmailThreadId);
    return {
      success: true,
      messageId: gmailThreadId,
      htmlContent: html,
      textContent: text,
      fromEmail: standardFromEmail,
      replyToEmail,
      subject,
      paymentLinkUrl: paymentLinkUrl || undefined,
    };
  } catch (err) {
    console.error("Error sending CRM invoice email via Gmail:", err);
    const raw = err instanceof Error ? err.message : "Unknown error";
    const friendly = raw.includes("gmail_revoked")
      ? "The linked Gmail connection was revoked — reconnect it under CRM → Mail."
      : raw;
    return { success: false, error: friendly };
  }
}

// Exported so the body can be rendered without sending (previews, checks).
export function buildTextBody(
  invoice: CrmInvoice,
  lineItems: CrmInvoiceLineItem[],
  customerName: string,
  personalMessage?: string,
  sentBy?: string,
  paymentLinkUrl?: string | null,
  introText?: string,
  signatureText?: string,
  stageDue?: StageDue | null
): string {
  const lines: string[] = [];
  lines.push(`${brandDefaults.name} - Invoice ${invoice.invoiceNumber}`);
  lines.push("");

  lines.push(introText || "Please find your invoice details below. Thank you for your business.");
  lines.push("");

  if (personalMessage) {
    lines.push("Message from our team:");
    lines.push(personalMessage);
    lines.push("");
  }

  lines.push(`Customer: ${customerName}`);
  lines.push(`Invoice Date: ${formatDate(invoice.createdAt)}`);
  if (invoice.dueDate) {
    lines.push(`Due Date: ${formatDate(invoice.dueDate)}`);
  }
  lines.push("");

  lines.push("Line Items:");
  if (lineItems.length > 0) {
    lineItems.forEach((item) => {
      const qty = parseFloat(item.quantity || "1");
      const price = asCurrency(item.lineTotal);
      lines.push(`- ${item.description} (Qty: ${qty}) - ${price}`);
    });
  } else {
    lines.push("- No items listed");
  }
  lines.push("");

  lines.push(`Subtotal: ${asCurrency(invoice.subtotal)}`);
  if (invoice.laborTotal && parseFloat(invoice.laborTotal) > 0) {
    lines.push(`Labor: ${asCurrency(invoice.laborTotal)}`);
  }
  lines.push(`TOTAL: ${asCurrency(invoice.total)}`);
  lines.push("");

  const amountPaid = parseFloat(invoice.amountPaid || "0");
  if (amountPaid > 0) {
    lines.push(`Amount Paid: ${asCurrency(amountPaid)}`);
  }
  
  const balanceDue = parseFloat(invoice.balanceDue || invoice.total || "0");
  if (stageDue && balanceDue > 0) {
    lines.push(`REMAINING ON THIS JOB: ${asCurrency(balanceDue)}`);
    lines.push(
      stageDue.dueNowCents > 0
        ? `DUE NOW${stageDue.dueLabel ? ` (${stageDue.dueLabel})` : ""}: ${asCurrency(stageDue.dueNowCents / 100)}`
        : "NOTHING IS DUE RIGHT NOW. We'll let you know when the next payment is due."
    );
  } else if (balanceDue > 0) {
    lines.push(`BALANCE DUE: ${asCurrency(balanceDue)}`);
  } else {
    lines.push("PAID IN FULL");
  }
  lines.push("");

  if (paymentLinkUrl) {
    // Nothing requested on a job billed in stages: the link is to look, not to pay.
    const nothingDueYet = !!stageDue && stageDue.dueNowCents <= 0;
    const payOnline = ONLINE_PAYMENTS_ENABLED && !nothingDueYet && balanceDue > 0;
    lines.push(`${payOnline ? "PAY ONLINE" : "VIEW INVOICE"}: ${paymentLinkUrl}`);
    if (payOnline) {
      // The card fee is the customer's: added on top at checkout, never taken out of the invoice.
      const payAmount = stageDue ? stageDue.dueNowCents / 100 : balanceDue;
      const fee = surchargeFor("card", payAmount);
      lines.push(
        `${ONLINE_ACH_ENABLED ? "Bank transfer is free. " : ""}Paying by card adds a ${surchargeLabel("card")} convenience fee (${asCurrency(fee)}), so a card is charged ${asCurrency(payAmount + fee)}.`
      );
    }
    lines.push("");
  }

  lines.push("To pay or ask questions about this invoice, please contact us at (706) 826-0644.");
  lines.push("");
  lines.push(signatureText || "Thank you for choosing Giesbrecht HVAC!");
  lines.push("");
  lines.push("Giesbrecht HVAC");
  lines.push("(706) 826-0644");
  lines.push("1530 Crescent Ct, Augusta, GA");
  if (sentBy) {
    lines.push("");
    lines.push(`Sent by: ${sentBy}`);
  }

  return lines.join("\n");
}

// Exported so the body can be rendered without sending (previews, checks).
//
// Same look as the quote email (crmQuoteEmail.ts): squared 4px corners,
// hairline slate borders, the maroon kept for the accent bar, the tag and the
// one button. The customer who signed the quote gets an invoice that plainly
// comes from the same company.
export function buildHtmlBody(
  invoice: CrmInvoice,
  lineItems: CrmInvoiceLineItem[],
  customerName: string,
  personalMessage?: string,
  sentBy?: string,
  paymentLinkUrl?: string | null,
  introText?: string,
  signatureText?: string,
  stageDue?: StageDue | null
): string {
  const brandName = brandDefaults.name;
  const brandColor = brandDefaults.color;

  const amountPaid = parseFloat(invoice.amountPaid || "0");
  const balanceDue = parseFloat(invoice.balanceDue || invoice.total || "0");
  // A job billed in stages shows what is due now, not the whole balance.
  const staged = !!stageDue && balanceDue > 0;
  const dueNow = stageDue ? stageDue.dueNowCents / 100 : 0;
  const paidInFull = balanceDue <= 0;
  const nothingDueYet = staged && dueNow <= 0;
  // What the Pay button collects (before any card fee).
  const payAmount = staged ? dueNow : balanceDue;
  const canPay = !!paymentLinkUrl && balanceDue > 0 && !nothingDueYet;
  const cardFeeAmount = surchargeFor("card", payAmount);

  const font = `font-family:Arial,Helvetica,sans-serif;`;
  const label = `margin:0 0 4px 0;color:#94a3b8;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.14em;${font}`;
  const value = `margin:0;color:#0f172a;font-size:15px;font-weight:700;${font}`;
  const card = `background:#f8fafc;border:1px solid #cbd5e1;border-radius:4px;`;
  const th = `padding:10px 14px;color:#64748b;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.14em;border-bottom:1px solid #cbd5e1;${font}`;
  const sumLabel = `padding:7px 16px;color:#475569;font-size:14px;${font}`;
  const sumValue = `padding:7px 16px;text-align:right;color:#0f172a;font-size:14px;${font}`;

  const headline = paidInFull
    ? "This invoice is paid in full"
    : staged && dueNow > 0
      ? "A payment is due on your job"
      : "Your invoice is ready";

  // The one figure that matters, next to who it is billed to.
  const atAGlance = paidInFull
    ? { label: "Status", value: "Paid in full", color: "#15803d", note: "" }
    : staged
      ? dueNow > 0
        ? { label: "Due now", value: asCurrency(dueNow), color: brandColor, note: stageDue?.dueLabel || "" }
        : { label: "Due now", value: "Nothing right now", color: "#0f172a", note: "" }
      : { label: "Balance due", value: asCurrency(balanceDue), color: brandColor, note: "" };

  const lineItemsHtml = lineItems.length > 0
    ? lineItems.map((item, i) => {
        const qty = parseFloat(item.quantity || "1");
        const last = i === lineItems.length - 1;
        const border = last ? "" : "border-bottom:1px solid #e2e8f0;";
        return `
                  <tr>
                    <td style="padding:11px 14px;${border}${font}">
                      <p style="margin:0;color:#0f172a;font-size:14px;font-weight:600;line-height:1.4;${font}">${esc(item.description)}</p>
                      ${item.partNumber ? `<p style="margin:3px 0 0 0;color:#64748b;font-size:12px;${font}">Part #: ${esc(item.partNumber)}</p>` : ""}
                    </td>
                    <td style="padding:11px 8px;text-align:center;color:#475569;font-size:14px;vertical-align:top;${border}${font}">${qty}</td>
                    <td style="padding:11px 14px;text-align:right;color:#0f172a;font-size:14px;font-weight:600;vertical-align:top;white-space:nowrap;${border}${font}">${esc(asCurrency(item.lineTotal))}</td>
                  </tr>`;
      }).join("")
    : `<tr><td colspan="3" style="padding:18px;text-align:center;color:#64748b;font-size:14px;${font}">No items listed</td></tr>`;

  const headCss = `
    :root { color-scheme: light only; }
    body { margin:0; padding:0; }
    table { border-collapse:collapse; }
    @media only screen and (max-width: 600px) {
      .container { width:100% !important; border-left:none !important; border-right:none !important; }
      .px-24 { padding-left:16px !important; padding-right:16px !important; }
      .stack-card { display:block !important; width:100% !important; box-sizing:border-box !important; margin:0 0 10px 0 !important; }
      .gap { display:none !important; }
    }
  `;

  // The button, and what paying online costs. The card fee is the customer's:
  // it is added on top at checkout and never comes out of the invoice.
  const feeNote = ONLINE_ACH_ENABLED
    ? `Bank transfer is free. Paying by card adds a ${surchargeLabel("card")} convenience fee (${asCurrency(cardFeeAmount)}), so a card is charged ${asCurrency(payAmount + cardFeeAmount)}.`
    : `Paying by card adds a ${surchargeLabel("card")} convenience fee (${asCurrency(cardFeeAmount)}), so the card is charged ${asCurrency(payAmount + cardFeeAmount)}.`;

  const actionHtml = canPay
    ? `
          <!-- Pay button -->
          <tr>
            <td class="px-24" style="padding:24px 24px 8px 24px;text-align:center;">
              <a href="${esc(paymentLinkUrl)}" style="display:inline-block;background:${brandColor};color:#ffffff;padding:15px 44px;border-radius:4px;text-decoration:none;font-weight:700;font-size:15px;letter-spacing:0.02em;${font}">${ONLINE_PAYMENTS_ENABLED ? "Pay now" : "View invoice"} &middot; ${esc(asCurrency(payAmount))}</a>
              ${ONLINE_PAYMENTS_ENABLED
                ? `<p style="margin:10px 0 0 0;color:#64748b;font-size:12px;line-height:1.5;${font}">${esc(feeNote)}</p>
              <p style="margin:4px 0 0 0;color:#94a3b8;font-size:12px;${font}">Secure checkout by Stripe. Opens in your browser, no account needed.</p>`
                : `<p style="margin:10px 0 0 0;color:#64748b;font-size:12px;line-height:1.5;${font}">Online payments are temporarily unavailable. Please call us to arrange payment.</p>`}
            </td>
          </tr>`
    : paymentLinkUrl
      ? `
          <!-- Nothing to pay right now: the link is to look, not to pay -->
          <tr>
            <td class="px-24" style="padding:24px 24px 8px 24px;text-align:center;">
              <a href="${esc(paymentLinkUrl)}" style="display:inline-block;background:${brandColor};color:#ffffff;padding:15px 44px;border-radius:4px;text-decoration:none;font-weight:700;font-size:15px;letter-spacing:0.02em;${font}">View your invoice</a>
              <p style="margin:10px 0 0 0;color:#64748b;font-size:12px;line-height:1.5;${font}">Nothing is due right now. We'll let you know when the next payment is due.</p>
            </td>
          </tr>`
      : "";

  const dueRowsHtml = staged
    ? `
                <tr>
                  <td style="${sumLabel}border-top:1px solid #cbd5e1;padding-top:11px;">Remaining on this job</td>
                  <td style="${sumValue}border-top:1px solid #cbd5e1;padding-top:11px;font-weight:700;">${esc(asCurrency(balanceDue))}</td>
                </tr>
                <tr>
                  <td style="padding:7px 16px 13px 16px;color:#0f172a;font-size:15px;font-weight:700;${font}">
                    Due now${dueNow > 0 && stageDue?.dueLabel ? `<span style="display:block;margin-top:2px;color:#64748b;font-size:12px;font-weight:400;">${esc(stageDue.dueLabel)}</span>` : ""}
                  </td>
                  <td style="padding:7px 16px 13px 16px;text-align:right;vertical-align:top;color:${dueNow > 0 ? brandColor : "#0f172a"};font-size:${dueNow > 0 ? "18px" : "14px"};font-weight:700;white-space:nowrap;${font}">
                    ${dueNow > 0 ? esc(asCurrency(dueNow)) : "Nothing right now"}
                  </td>
                </tr>`
    : `
                <tr>
                  <td style="padding:11px 16px 13px 16px;border-top:1px solid #cbd5e1;color:#0f172a;font-size:15px;font-weight:700;${font}">
                    ${paidInFull ? "Status" : "Balance due"}
                  </td>
                  <td style="padding:11px 16px 13px 16px;border-top:1px solid #cbd5e1;text-align:right;color:${paidInFull ? "#15803d" : brandColor};font-size:18px;font-weight:700;white-space:nowrap;${font}">
                    ${paidInFull ? "Paid in full" : esc(asCurrency(balanceDue))}
                  </td>
                </tr>`;

  return `<!doctype html>
<html>
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Invoice ${esc(invoice.invoiceNumber)} from ${esc(brandName)}</title>
  <style type="text/css">${headCss}</style>
</head>
<body style="margin:0;padding:0;font-family:Arial,Helvetica,sans-serif;background-color:#eef1f4;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eef1f4;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" cellpadding="0" cellspacing="0" class="container" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #cbd5e1;border-radius:4px;overflow:hidden;">

          <!-- Maroon accent bar -->
          <tr>
            <td style="height:4px;background:${brandColor};font-size:0;line-height:0;">&nbsp;</td>
          </tr>

          <!-- Header: brand left, squared INVOICE tag right -->
          <tr>
            <td class="px-24" style="padding:22px 24px 18px 24px;border-bottom:1px solid #e2e8f0;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td style="vertical-align:middle;">
                    <p style="margin:0;color:#0f172a;font-size:20px;font-weight:800;letter-spacing:-0.2px;${font}">${esc(brandName)}</p>
                    <p style="margin:5px 0 0 0;color:#64748b;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.16em;${font}">Heating &amp; Cooling &middot; Wrens, GA</p>
                  </td>
                  <td style="vertical-align:middle;text-align:right;">
                    <span style="display:inline-block;border:1px solid ${brandColor};color:${brandColor};padding:6px 12px;border-radius:3px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.14em;${font}">Invoice</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Reference block -->
          <tr>
            <td class="px-24" style="padding:20px 24px 0 24px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="${card}">
                <tr>
                  <td style="padding:14px 16px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                      <tr>
                        <td style="width:50%;vertical-align:top;">
                          <p style="${label}">Invoice number</p>
                          <p style="${value}">${esc(invoice.invoiceNumber || "")}</p>
                        </td>
                        <td style="width:50%;vertical-align:top;text-align:right;">
                          <p style="${label}">Invoice date</p>
                          <p style="${value}font-size:14px;">${esc(formatDate(invoice.createdAt))}</p>
                        </td>
                      </tr>
                      ${invoice.dueDate ? `
                      <tr>
                        <td></td>
                        <td style="padding-top:12px;vertical-align:top;text-align:right;">
                          <p style="${label}">Due date</p>
                          <p style="${value}font-size:14px;">${esc(formatDate(invoice.dueDate))}</p>
                        </td>
                      </tr>` : ""}
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Greeting -->
          <tr>
            <td class="px-24" style="padding:22px 24px 4px 24px;">
              <h2 style="margin:0;color:#0f172a;font-size:19px;font-weight:700;letter-spacing:-0.2px;${font}">${headline}</h2>
              <p style="margin:9px 0 0 0;color:#475569;font-size:14px;line-height:1.6;${font}">
                ${escLines(introText || "Please find your invoice details below. Thank you for your business.")}
              </p>
            </td>
          </tr>

          <!-- Who it is billed to, and the one figure that matters -->
          <tr>
            <td class="px-24" style="padding:16px 24px 0 24px;">
              <!-- The cells are the cards, so the two are always the same height. -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:0;">
                <tr>
                  <td class="stack-card" style="width:49%;vertical-align:top;${card}padding:13px 16px;">
                    <p style="${label}">Billed to</p>
                    <p style="${value}">${esc(customerName || "Valued Customer")}</p>
                  </td>
                  <td class="gap" style="width:2%;font-size:0;line-height:0;">&nbsp;</td>
                  <td class="stack-card" style="width:49%;vertical-align:top;${card}padding:13px 16px;">
                    <p style="${label}">${atAGlance.label}</p>
                    <p style="${value}color:${atAGlance.color};">${esc(atAGlance.value)}</p>
                    ${atAGlance.note ? `<p style="margin:3px 0 0 0;color:#64748b;font-size:12px;line-height:1.45;${font}">${esc(atAGlance.note)}</p>` : ""}
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          ${personalMessage ? `
          <!-- Personal note from the sender -->
          <tr>
            <td class="px-24" style="padding:16px 24px 0 24px;">
              <div style="border-left:3px solid ${brandColor};background:#f8fafc;padding:12px 14px;">
                <p style="margin:0;color:#334155;font-size:14px;line-height:1.6;${font}">${escLines(personalMessage)}</p>
              </div>
            </td>
          </tr>
          ` : ""}
${actionHtml}

          <!-- Invoice details -->
          <tr>
            <td class="px-24" style="padding:22px 24px 0 24px;">
              <p style="${label}margin-bottom:8px;">Invoice details</p>
              <table role="table" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #cbd5e1;border-radius:4px;border-collapse:separate;border-spacing:0;overflow:hidden;">
                <thead>
                  <tr style="background:#f8fafc;">
                    <th style="${th}text-align:left;">Description</th>
                    <th style="${th}padding-left:8px;padding-right:8px;text-align:center;">Qty</th>
                    <th style="${th}text-align:right;">Price</th>
                  </tr>
                </thead>
                <tbody>${lineItemsHtml}
                </tbody>
              </table>
            </td>
          </tr>

          <!-- Totals -->
          <tr>
            <td class="px-24" style="padding:12px 24px 0 24px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="${card}border-collapse:separate;border-spacing:0;">
                <tr>
                  <td style="${sumLabel}padding-top:12px;">Subtotal</td>
                  <td style="${sumValue}padding-top:12px;">${esc(asCurrency(invoice.subtotal))}</td>
                </tr>
                ${invoice.laborTotal && parseFloat(invoice.laborTotal) > 0 ? `
                <tr>
                  <td style="${sumLabel}">Labor</td>
                  <td style="${sumValue}">${esc(asCurrency(invoice.laborTotal))}</td>
                </tr>` : ""}
                <tr>
                  <td style="${sumLabel}color:#0f172a;font-weight:700;">Total</td>
                  <td style="${sumValue}font-weight:700;">${esc(asCurrency(invoice.total))}</td>
                </tr>
                ${amountPaid > 0 ? `
                <tr>
                  <td style="${sumLabel}color:#15803d;">Amount paid</td>
                  <td style="${sumValue}color:#15803d;">-${esc(asCurrency(amountPaid))}</td>
                </tr>` : ""}${dueRowsHtml}
              </table>
            </td>
          </tr>

          <!-- Questions -->
          <tr>
            <td class="px-24" style="padding:16px 24px 24px 24px;">
              <div style="border:1px solid #cbd5e1;border-radius:4px;padding:13px 16px;">
                <p style="margin:0;color:#475569;font-size:13px;line-height:1.6;${font}">
                  <strong style="color:#0f172a;">Questions?</strong> Call us at <a href="tel:+17068260644" style="color:${brandColor};font-weight:700;text-decoration:none;">(706)&nbsp;826-0644</a> or just reply to this email &mdash; it comes straight to us.
                </p>
              </div>
              ${signatureText ? `
              <p style="margin:16px 0 0 0;color:#475569;font-size:13px;line-height:1.6;${font}">${escLines(signatureText)}</p>
              ` : ""}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:#f8fafc;padding:18px 24px;text-align:center;border-top:1px solid #e2e8f0;">
              <p style="margin:0;font-weight:700;color:#0f172a;font-size:13px;${font}">${esc(brandName)}</p>
              <p style="margin:6px 0 0 0;font-size:12px;color:#64748b;${font}">(706) 826-0644 &middot; 1530 Crescent Ct, Augusta, GA</p>
              <p style="margin:8px 0 0 0;font-size:11px;color:#94a3b8;${font}">Licensed &amp; insured &middot; Serving Augusta, GA and surrounding areas</p>
              ${sentBy ? `<p style="margin:8px 0 0 0;font-size:11px;color:#94a3b8;${font}">Sent by: ${esc(sentBy)}</p>` : ""}
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
