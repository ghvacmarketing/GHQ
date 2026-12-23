// Who hears about an online payment, and how:
//   • the office: an in-app notification for every owner/admin (the push
//     bridge turns those into phone pushes), plus an email for the events
//     somebody has to act on (failed, duplicate, refund problems);
//   • the customer: GHQ's own receipt for "bank transfer started", "paid",
//     "failed" and "refunded", so nobody has to guess whether it went through.
// Everything here is best-effort: a notice that fails must never undo or
// block the payment record itself.

import { Resend } from "resend";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { storage } from "../storage";
import { crmNotifications, crmUsers, type PaymentAttempt } from "@shared/schema";
import { OFFICE_PHONE } from "@shared/online-payments";
import { centsToMoney, confirmationCode, failureForCustomer, paymentMethodLabel } from "@shared/payment-status";
import { pickGmailSender } from "../services/crmInvoiceEmail";
import { sendEmail as sendViaGmail } from "../services/gmailService";

const BRAND = "Giesbrecht HVAC";
const BRAND_COLOR = "#711419";
const PAYMENT_ALERT_EMAILS_KEY = "payment_alert_emails";

export type OfficeEvent =
  | "paid"
  | "started"
  | "failed"
  | "duplicate_refunded"
  | "duplicate_review"
  | "refund_failed"
  | "refund_seen";

export type CustomerEvent = "paid" | "started" | "failed" | "refunded";

export interface NoticeContext {
  /** "Invoice #1042", "Deposit for Quote #Q-118", "Deposit - Install agreement" */
  label: string;
  customerName: string | null;
  customerEmail: string | null;
  /** The GHQ page the customer paid from (never a processor link). */
  pageUrl: string | null;
  /** Where the in-app notification opens in the CRM. */
  crmEntityType: "invoice" | "quote" | "signature_document";
  crmEntityId: string;
  crmUrl: string;
  /** A job billed in stages with more still to come after this payment:
   *  one plain sentence for the receipt, or null. */
  moreToCome?: string | null;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

const easternDate = (d: Date | null | undefined) =>
  (d || new Date()).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }) + " ET";

function methodText(a: PaymentAttempt): string {
  return paymentMethodLabel({ method: a.method, pmBrand: a.pmBrand, pmLast4: a.pmLast4 });
}

// ── Office ──────────────────────────────────────────────────────────────

function officeCopy(a: PaymentAttempt, event: OfficeEvent, ctx: NoticeContext): { title: string; preview: string; email: boolean } {
  const who = ctx.customerName || "A customer";
  const amount = centsToMoney(a.amountCents);
  const refund = centsToMoney(Math.max(a.refundDueCents, a.refundedCents));
  switch (event) {
    case "paid":
      return {
        title: `Paid online: ${ctx.label}`,
        preview: `${who} paid ${amount} by ${methodText(a)}. ${confirmationCode(a.id)}`,
        email: false,
      };
    case "started":
      return {
        title: `Bank transfer started: ${ctx.label}`,
        preview: `${who} submitted ${amount} by bank transfer. It clears in 3-5 business days. Do not collect it again.`,
        email: false,
      };
    case "failed":
      return {
        title: `Online payment failed: ${ctx.label}`,
        preview: `${who}'s ${a.method === "ach" ? "bank transfer" : "card payment"} of ${amount} did not go through${a.failureReason ? ` (${a.failureReason})` : ""}. Nothing was collected. They can pay again.`,
        email: true,
      };
    case "duplicate_refunded":
      return {
        title: `Duplicate payment refunded: ${ctx.label}`,
        preview: `${who} paid ${amount} online, but ${ctx.label} was already paid${a.duplicateReason === "overpaid" ? " in part" : ""}. GHQ refunded ${refund} automatically. ${confirmationCode(a.id)}`,
        email: true,
      };
    case "duplicate_review":
      return {
        title: `Possible double payment: ${ctx.label}`,
        preview: `An older online payment of ${amount} from ${who} was found for ${ctx.label}, which was already paid. It was NOT refunded automatically. Please review it in Stripe.`,
        email: true,
      };
    case "refund_failed":
      return {
        title: `Refund needs attention: ${ctx.label}`,
        preview: `GHQ could not refund ${refund} to ${who} for a duplicate payment on ${ctx.label}${a.refundError ? ` (${a.refundError})` : ""}. Please refund it in Stripe.`,
        email: true,
      };
    case "refund_seen":
      return {
        title: `Refund issued in Stripe: ${ctx.label}`,
        preview: `${centsToMoney(a.refundedCents)} was refunded to ${who} in Stripe. GHQ still shows ${ctx.label} as paid. Adjust it if needed.`,
        email: true,
      };
  }
}

async function officeEmails(): Promise<string[]> {
  const stored = await storage.getSetting(PAYMENT_ALERT_EMAILS_KEY).catch(() => undefined);
  if (stored) {
    return stored.value.split(",").map((e) => e.trim()).filter((e) => e.includes("@"));
  }
  const rows = await db
    .select({ email: crmUsers.email })
    .from(crmUsers)
    .where(and(eq(crmUsers.isActive, true), inArray(crmUsers.role, ["owner", "admin"])));
  return Array.from(new Set(rows.map((r) => (r.email || "").trim()).filter((e) => e.includes("@"))));
}

export async function alertOffice(a: PaymentAttempt, event: OfficeEvent, ctx: NoticeContext): Promise<void> {
  const copy = officeCopy(a, event, ctx);
  try {
    const admins = await db
      .select({ id: crmUsers.id })
      .from(crmUsers)
      .where(and(eq(crmUsers.isActive, true), inArray(crmUsers.role, ["owner", "admin"])));
    if (admins.length > 0) {
      await db.insert(crmNotifications).values(
        admins.map((u) => ({
          userId: u.id,
          type: "system" as const,
          title: copy.title,
          preview: copy.preview,
          entityType: ctx.crmEntityType,
          entityId: ctx.crmEntityId,
        })),
      );
    }
  } catch (err: any) {
    console.error(`[payments] office notification failed (${event}):`, err?.message || err);
  }

  if (!copy.email) return;
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return;
    const to = await officeEmails();
    if (to.length === 0) return;
    const html = `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;border:1px solid #cbd5e1;border-radius:4px;overflow:hidden;">
  <div style="height:4px;background:${BRAND_COLOR};"></div>
  <div style="padding:20px 24px;">
    <p style="margin:0;color:#0f172a;font-size:17px;font-weight:800;">${esc(copy.title)}</p>
    <p style="margin:8px 0 14px 0;color:#334155;font-size:14px;line-height:1.5;">${esc(copy.preview)}</p>
    <a href="${esc(ctx.crmUrl)}" style="display:inline-block;background:${BRAND_COLOR};color:#ffffff;padding:10px 22px;border-radius:4px;text-decoration:none;font-weight:700;font-size:13px;">Open in GHQ</a>
  </div>
  <div style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:10px 24px;">
    <p style="margin:0;color:#94a3b8;font-size:11px;">Internal payment alert · reference ${esc(confirmationCode(a.id))}</p>
  </div>
</div>`;
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({
      from: "quotes@ghvacinc.com",
      to,
      subject: copy.title,
      html,
      text: `${copy.title}\n\n${copy.preview}\n\nOpen: ${ctx.crmUrl}`,
      headers: { "X-Entity-Ref-ID": `payment-${event}-${a.id}` },
    });
    if (error) console.error(`[payments] office email error (${event}):`, (error as any)?.message || error);
  } catch (err: any) {
    console.error(`[payments] office email failed (${event}):`, err?.message || err);
  }
}

// ── Customer ────────────────────────────────────────────────────────────

function customerCopy(a: PaymentAttempt, event: CustomerEvent, ctx: NoticeContext): {
  subject: string;
  headline: string;
  body: string[];
  rows: Array<[string, string]>;
} {
  const amount = centsToMoney(a.amountCents);
  const rows: Array<[string, string]> = [
    ["For", ctx.label],
    ["Amount", amount],
    ["Paid with", methodText(a)],
    ["Confirmation", confirmationCode(a.id)],
  ];
  switch (event) {
    case "paid":
      rows.splice(2, 0, ["Date", easternDate(a.paidAt)]);
      return {
        subject: `Payment received - ${ctx.label}`,
        headline: "Payment received. Thank you!",
        body: [
          `We received your payment of ${amount} for ${ctx.label}.`,
          "You're all set. Nothing else is due for this payment, and you do not need to pay again.",
          ...(ctx.moreToCome ? [ctx.moreToCome] : []),
        ],
        rows,
      };
    case "started":
      rows.splice(2, 0, ["Submitted", easternDate(a.createdAt)]);
      return {
        subject: `Bank transfer received - ${ctx.label}`,
        headline: "We received your bank transfer.",
        body: [
          `Your bank transfer of ${amount} for ${ctx.label} is on its way. Bank transfers take 3 to 5 business days to clear.`,
          "You do not need to pay again. We'll email you when it clears.",
        ],
        rows,
      };
    case "failed":
      return {
        subject: `Payment did not go through - ${ctx.label}`,
        headline: "Your payment did not go through.",
        body: [
          `Your ${a.method === "ach" ? "bank transfer" : "payment"} of ${amount} for ${ctx.label} was not completed.${failureForCustomer(a.failureReason) ? ` ${failureForCustomer(a.failureReason)}.` : ""}`,
          "No money was collected. You can pay again from the link below, or call us and we'll help.",
        ],
        rows,
      };
    case "refunded": {
      const refund = centsToMoney(Math.max(a.refundedCents, a.refundDueCents));
      rows.splice(2, 0, ["Refunded", refund]);
      return {
        subject: `Refund issued - ${ctx.label}`,
        headline: "We refunded a duplicate payment.",
        body: [
          `We received a payment of ${amount} for ${ctx.label}, but it had already been paid. We refunded ${refund} to the same ${a.method === "ach" ? "bank account" : "card"}.`,
          `Refunds usually appear within ${a.method === "ach" ? "5 to 10" : "5 to 7"} business days. You don't need to do anything.`,
        ],
        rows,
      };
    }
  }
}

function customerHtml(copy: ReturnType<typeof customerCopy>, ctx: NoticeContext): string {
  const rowsHtml = copy.rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:5px 16px 5px 0;color:#64748b;font-size:13px;white-space:nowrap;vertical-align:top;">${esc(k)}</td><td style="padding:5px 0;color:#0f172a;font-size:13px;font-weight:600;">${esc(v)}</td></tr>`,
    )
    .join("");
  const greeting = ctx.customerName ? `Hi ${esc(ctx.customerName.split(" ")[0])},` : "Hello,";
  return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">
  <div style="background:${BRAND_COLOR};padding:20px 24px;border-radius:10px 10px 0 0">
    <div style="color:#fff;font-size:18px;font-weight:700">${BRAND}</div>
  </div>
  <div style="border:1px solid #eee;border-top:none;padding:24px;border-radius:0 0 10px 10px">
    <p style="margin:0 0 6px 0;font-size:18px;font-weight:800;color:#0f172a">${esc(copy.headline)}</p>
    <p style="font-size:15px;margin:14px 0 0 0">${greeting}</p>
    ${copy.body.map((p) => `<p style="font-size:15px;line-height:1.6;margin:10px 0 0 0">${esc(p)}</p>`).join("")}
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0 4px 0;border-top:1px solid #eee;padding-top:10px;width:100%">${rowsHtml}</table>
    ${ctx.pageUrl ? `<p style="text-align:center;margin:22px 0 6px 0"><a href="${esc(ctx.pageUrl)}" style="background:${BRAND_COLOR};color:#fff;text-decoration:none;padding:11px 26px;border-radius:8px;font-weight:700;font-size:14px;display:inline-block">View details</a></p>` : ""}
    <p style="font-size:12px;color:#888;line-height:1.5;margin:18px 0 0 0">Questions? Call us at ${esc(OFFICE_PHONE)}.</p>
  </div>
</div>`;
}

export async function sendCustomerNotice(a: PaymentAttempt, event: CustomerEvent, ctx: NoticeContext): Promise<void> {
  try {
    const to = (a.payerEmail || ctx.customerEmail || "").trim();
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return;

    // The office's global "automated emails" mute also mutes receipts.
    const mute = await storage.getSetting("automated_email_enabled").catch(() => undefined);
    if (mute && mute.value === "false") return;

    const copy = customerCopy(a, event, ctx);
    const html = customerHtml(copy, ctx);
    const text = [
      copy.headline,
      "",
      ...copy.body,
      "",
      ...copy.rows.map(([k, v]) => `${k}: ${v}`),
      ...(ctx.pageUrl ? ["", `View details: ${ctx.pageUrl}`] : []),
      "",
      `Questions? Call us at ${OFFICE_PHONE}.`,
    ].join("\n");

    // Same convention as invoices and e-sign: a connected Gmail mailbox first
    // (owner/admin), so replies land with a person; Resend as the fallback.
    try {
      const sender = await pickGmailSender();
      if (sender) {
        await sendViaGmail(sender, { to: [to], subject: copy.subject, html, text });
        return;
      }
    } catch (err: any) {
      console.error(`[payments] Gmail receipt failed (${event}), trying Resend:`, err?.message || err);
    }
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return;
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({
      from: process.env.SIGNATURE_FROM_EMAIL || "signatures@ghvacinc.com",
      to: [to],
      subject: copy.subject,
      html,
      text,
      headers: { "X-Entity-Ref-ID": `payment-${event}-${a.id}` },
    });
    if (error) console.error(`[payments] receipt email error (${event}):`, (error as any)?.message || error);
  } catch (err: any) {
    console.error(`[payments] receipt failed (${event}):`, err?.message || err);
  }
}
