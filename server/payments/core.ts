// ── The double-payment guard ────────────────────────────────────────────
// Everything that can start, confirm or record an online payment goes
// through this file. The rules it enforces:
//
//   1. ONE live checkout per target. A partial unique index on
//      payment_attempts makes a second live attempt for the same invoice /
//      quote deposit / e-sign deposit impossible at the database level.
//   2. SINGLE-USE checkouts. Each attempt is one Stripe Checkout Session that
//      can be completed once and expires after 30 minutes. GHQ never creates
//      reusable Payment Links any more.
//   3. ASK BEFORE ISSUING. Before a new checkout is handed out, the previous
//      one is checked with Stripe. Paid or processing means no new checkout.
//      If Stripe can't be reached, GHQ refuses (fails closed).
//   4. ONE RECORDER. syncAttempt() is the only code that marks anything paid.
//      The webhook, the return page and the background reconciler all call
//      it, and running it twice changes nothing (appliedAt, row locks).
//   5. LAST RESORT. If a payment still lands on something already paid
//      another way, it is flagged, the office is alerted, and it is refunded.

import type Stripe from "stripe";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db";
import { storage } from "../storage";
import { getUncachableStripeClient } from "../stripeClient";
import {
  crmAgreements,
  crmCustomers,
  crmInvoiceLineItems,
  crmInvoices,
  crmPayments,
  crmQuoteLineItems,
  crmQuotes,
  crmWorkOrders,
  maintenanceVisits,
  paymentAttempts,
  signatureDocuments,
  signatureRecipients,
  LIVE_PAYMENT_ATTEMPT_STATUSES,
  type CrmInvoice,
  type CrmQuote,
  type PaymentAttempt,
  type PaymentAttemptMeta,
  type PaymentAttemptStatus,
  type PaymentTargetType,
} from "@shared/schema";
import { surchargeFor, surchargeLabel, surchargeLineDescription, type PaymentMethod } from "@shared/payment-fees";
import {
  ONLINE_ACH_ENABLED,
  ONLINE_PAYMENTS_ENABLED,
  ONLINE_PAYMENTS_OFF_MESSAGE,
  OFFICE_PHONE,
  PAYMENTS_SANDBOX,
} from "@shared/online-payments";
import {
  centsToMoney,
  confirmationCode,
  type PayAttemptView,
  type PayCheckoutReply,
  type PayOption,
  type PayProgress,
  type PayStaffView,
  type PayStatus,
} from "@shared/payment-status";
import {
  createProgressInvoice,
  findProgressInvoiceForQuote,
  getInvoiceProgress,
  invoiceBalanceCents,
  isProgressQuote,
  syncQuoteDepositFromInvoice,
} from "./progress";
import { alertOffice, sendCustomerNotice, type NoticeContext } from "./notices";
import { isSelectionLocked, selectionLockedMessage } from "./quote-lock";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Checkouts live for the shortest window Stripe allows (30 min; a minute of
 *  slack so clock drift never trips Stripe's minimum). */
const CHECKOUT_TTL_MS = 31 * 60_000;
/** Don't hand back a checkout that is about to expire under the customer. */
const REUSE_MIN_REMAINING_MS = 5 * 60_000;
/** Stripe's minimum charge. */
const MIN_CHARGE_CENTS = 50;
/** A duplicate is refunded automatically only while it is recent. Older
 *  finds (past payments discovered later) go to the office for review. */
const AUTO_REFUND_WINDOW_MS = 14 * 24 * 60 * 60_000;
const DEFAULT_DEPOSIT_PERCENTAGE = 50;
/** Quote types that take an online deposit (matches stored values). */
const DEPOSIT_QUOTE_TYPES = ["custom_install", "proposal", "custom_service"];

/** Postgres "unique violation". Drizzle wraps driver errors, so the code may
 *  sit on the error itself or on its cause. */
function isUniqueViolation(err: any): boolean {
  return err?.code === "23505" || err?.cause?.code === "23505";
}

export class PayError extends Error {
  constructor(
    public httpStatus: number,
    public code: NonNullable<PayCheckoutReply["code"]>,
    message: string,
  ) {
    super(message);
  }
}

const toCents = (v: unknown): number => Math.round((parseFloat(String(v ?? "0")) || 0) * 100);
const dollars = (cents: number): string => (cents / 100).toFixed(2);
const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export function publicHost(): string {
  return process.env.PUBLIC_DOMAIN || process.env.REPLIT_DOMAINS?.split(",")[0] || "www.ghvac.app";
}

/** Base URL for customer-facing links. Production always uses the public
 *  domain; the local sandbox uses whatever host the request came in on. */
export function publicBaseUrl(req?: { protocol?: string; get?: (h: string) => string | undefined }): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  if (process.env.NODE_ENV !== "production" && req?.get) {
    const host = req.get("host");
    if (host) return `${req.protocol || "http"}://${host}`;
  }
  return `https://${publicHost()}`;
}

async function stripeClient(): Promise<Stripe> {
  const key = process.env.STRIPE_KEY || "";
  if (!key) throw new PayError(503, "error", "Online payments are not configured.");
  if (PAYMENTS_SANDBOX && !key.startsWith("sk_test_")) {
    // The sandbox override must never drive a live Stripe account.
    throw new PayError(503, "error", "Sandbox mode requires a Stripe test key.");
  }
  return getUncachableStripeClient();
}

const isStripeMissing = (err: any) => err?.code === "resource_missing" || err?.statusCode === 404;

export async function getDepositPercentage(): Promise<number> {
  const setting = await storage.getSetting("stripe_deposit_percentage");
  if (setting) {
    const parsed = parseInt(setting.value, 10);
    if (!isNaN(parsed) && parsed >= 1 && parsed <= 100) return parsed;
  }
  return DEFAULT_DEPOSIT_PERCENTAGE;
}

// ── What is owed (per target kind) ──────────────────────────────────────

interface SessionParts {
  lineItems: Stripe.Checkout.SessionCreateParams.LineItem[];
  metadata: Record<string, string>;
  methodTypes: Stripe.Checkout.SessionCreateParams.PaymentMethodType[];
  description: string;
}

export interface ChargePlan {
  kind: PaymentTargetType;
  targetId: string;
  found: boolean;
  label: string;
  paid: boolean;
  paidAt: Date | null;
  /** Customer-facing reason nothing can be paid online here, or null. */
  unavailable: string | null;
  amountDueCents: number;
  /** Progress invoices only: the payment schedule and where it stands. */
  progress?: PayProgress | null;
  options: PayOption[];
  legacyPaymentLinkId: string | null;
  contactEmail: string | null;
  contactName: string | null;
  /** Public GHQ page for this target (path only), when it has one. */
  pagePath: string | null;
  crm: { type: NoticeContext["crmEntityType"]; id: string; url: string };
  meta: PaymentAttemptMeta;
  build(method: PaymentMethod): SessionParts;
}

const crmUrl = (path: string) => `https://${publicHost()}${path}`;

function missingPlan(kind: PaymentTargetType, targetId: string): ChargePlan {
  return {
    kind,
    targetId,
    found: false,
    label: "Payment",
    paid: false,
    paidAt: null,
    unavailable: "We couldn't find this record.",
    amountDueCents: 0,
    options: [],
    legacyPaymentLinkId: null,
    contactEmail: null,
    contactName: null,
    pagePath: null,
    crm: { type: "invoice", id: targetId, url: crmUrl("/crm") },
    meta: {},
    build: () => {
      throw new PayError(404, "not_found", "Not found");
    },
  };
}

const methodTypesFor = (method: PaymentMethod): Stripe.Checkout.SessionCreateParams.PaymentMethodType[] =>
  method === "ach" ? ["us_bank_account"] : ["card"];

function enabledMethods(): PaymentMethod[] {
  return ONLINE_ACH_ENABLED ? ["card", "ach"] : ["card"];
}

async function planInvoice(invoiceId: string): Promise<ChargePlan> {
  const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, invoiceId));
  if (!invoice) return missingPlan("invoice", invoiceId);

  const paid = invoice.status === "paid";
  // A progress invoice is collected in stages: only what the office has
  // asked for so far is payable online, never the whole balance.
  const progress = await getInvoiceProgress(invoice);
  const balanceCents = progress
    ? progress.dueNowCents
    : toCents(invoice.balanceDue?.toString() || invoice.total?.toString() || "0");
  let unavailable: string | null = null;
  if (invoice.status === "void") unavailable = "This invoice has been voided.";
  else if (invoice.status === "draft") unavailable = "This invoice isn't finalized yet.";
  else if (!paid && balanceCents <= 0) {
    unavailable = progress
      ? "No payment is due right now. We'll let you know when the next payment is due."
      : "Nothing is due on this invoice.";
  }
  else if (!paid && balanceCents < MIN_CHARGE_CENTS)
    unavailable = `The balance is below the online payment minimum. Please call us at ${OFFICE_PHONE}.`;

  let contactEmail: string | null = null;
  let contactName: string | null = null;
  if (invoice.customerId) {
    const [customer] = await db
      .select({ name: crmCustomers.name, email: crmCustomers.email })
      .from(crmCustomers)
      .where(eq(crmCustomers.id, invoice.customerId))
      .limit(1);
    contactEmail = customer?.email || null;
    contactName = customer?.name || null;
  }

  const invoiceLabel = `Invoice #${invoice.invoiceNumber}`;
  const label = (progress?.dueLabel ? `${invoiceLabel} - ${progress.dueLabel}` : invoiceLabel).slice(0, 200);
  const amountsFor = (method: PaymentMethod) => {
    const surchargeCents = Math.round(surchargeFor(method, balanceCents / 100) * 100);
    return { baseCents: balanceCents, surchargeCents, amountCents: balanceCents + surchargeCents };
  };

  return {
    kind: "invoice",
    targetId: invoice.id,
    found: true,
    label,
    paid,
    paidAt: invoice.paidAt || null,
    unavailable,
    amountDueCents: paid ? 0 : Math.max(0, balanceCents),
    progress,
    options: paid || unavailable ? [] : enabledMethods().map((method) => ({ method, ...amountsFor(method) })),
    legacyPaymentLinkId: invoice.stripePaymentLinkId || null,
    contactEmail,
    contactName,
    pagePath: invoice.viewToken ? `/i/${invoice.viewToken}` : null,
    crm: { type: "invoice", id: invoice.id, url: crmUrl(`/crm/invoices/${invoice.id}`) },
    meta: { label },
    build(method) {
      const a = amountsFor(method);
      return {
        description: label,
        methodTypes: methodTypesFor(method),
        lineItems: [
          {
            price_data: {
              currency: "usd",
              product_data: { name: label, description: "Payment for HVAC Service Invoice" },
              unit_amount: a.baseCents,
            },
            quantity: 1,
          },
          ...(a.surchargeCents > 0
            ? [
                {
                  price_data: {
                    currency: "usd",
                    product_data: { name: surchargeLineDescription(method) },
                    unit_amount: a.surchargeCents,
                  },
                  quantity: 1,
                },
              ]
            : []),
        ],
        metadata: {
          type: "invoice_payment",
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          paymentMethod: method,
          surchargeAmount: dollars(a.surchargeCents),
        },
      };
    },
  };
}

async function planQuoteDeposit(quoteId: string, selectedOptionInput?: string | null): Promise<ChargePlan> {
  const [quote] = await db.select().from(crmQuotes).where(eq(crmQuotes.id, quoteId));
  if (!quote) return missingPlan("quote_deposit", quoteId);

  // Once the customer has signed and gone to checkout their choice is fixed
  // (./quote-lock.ts): every plan is for that option, whatever is asked for.
  const selectedOption = isSelectionLocked(quote)
    ? quote.selectedOption || null
    : (selectedOptionInput ?? quote.selectedOption ?? "") || null;
  let total = parseFloat(quote.total?.toString() || "0") || 0;
  let optionDescription = quote.title || "HVAC Installation";
  if (selectedOption) {
    const lineItems = await db.select().from(crmQuoteLineItems).where(eq(crmQuoteLineItems.quoteId, quoteId));
    const optionItems = lineItems.filter((item) => item.optionTag === selectedOption || !item.optionTag);
    if (optionItems.length > 0) {
      total = optionItems.reduce((sum, item) => sum + (parseFloat(item.lineTotal?.toString() || "0") || 0), 0);
      optionDescription = `${selectedOption} - ${quote.title || "HVAC Installation"}`;
    }
  }

  const pct = await getDepositPercentage();
  const paid = !!quote.depositPaidAt;
  let unavailable: string | null = null;
  if (!DEPOSIT_QUOTE_TYPES.includes((quote.quoteType || "").toLowerCase())) {
    unavailable = "Online deposits aren't available for this quote.";
  } else if (!paid && total <= 0) {
    unavailable = "This quote has no total to take a deposit on.";
  }

  // The fee is charged on the deposit's share of the surcharged total; the
  // CONTRACT deposit (base) is the percent of the un-surcharged total and is
  // what later offsets the balance invoice.
  const amountsFor = (method: PaymentMethod) => {
    const surchargedTotal = total + surchargeFor(method, total);
    const amountCents = Math.max(MIN_CHARGE_CENTS, Math.round((surchargedTotal * pct) / 100 * 100));
    const baseCents = Math.min(amountCents, Math.round((total * pct) / 100 * 100));
    return { amountCents, baseCents, surchargeCents: amountCents - baseCents };
  };

  const label = `Deposit for Quote #${quote.quoteNumber}`;
  return {
    kind: "quote_deposit",
    targetId: quote.id,
    found: true,
    label,
    paid,
    paidAt: quote.depositPaidAt || null,
    unavailable,
    amountDueCents: paid || unavailable ? 0 : amountsFor("ach").baseCents,
    options: paid || unavailable ? [] : enabledMethods().map((method) => ({ method, ...amountsFor(method) })),
    legacyPaymentLinkId: quote.stripePaymentLinkId || null,
    contactEmail: quote.customerEmail || null,
    contactName: quote.customerName || null,
    pagePath: quote.viewToken ? `/q/${quote.viewToken}` : null,
    crm: { type: "quote", id: quote.id, url: crmUrl(`/crm/quotes/${quote.id}`) },
    meta: { label, selectedOption, depositPercentage: pct, quoteTotal: total },
    build(method) {
      const a = amountsFor(method);
      const feeNote =
        a.surchargeCents > 0
          ? ` (includes ${surchargeLabel(method)} online payment convenience fee for ${method === "ach" ? "bank transfer (ACH)" : "credit/debit card"})`
          : "";
      return {
        description: label,
        methodTypes: methodTypesFor(method),
        lineItems: [
          {
            price_data: {
              currency: "usd",
              product_data: { name: label, description: `${pct}% deposit for ${optionDescription}${feeNote}`.slice(0, 500) },
              unit_amount: a.amountCents,
            },
            quantity: 1,
          },
        ],
        metadata: {
          type: "quote_deposit",
          quoteId: quote.id,
          quoteNumber: quote.quoteNumber,
          depositPercentage: String(pct),
          selectedOption: selectedOption || "",
          paymentMethod: method,
          surchargeAmount: dollars(a.surchargeCents),
          baseDepositAmount: dollars(a.baseCents),
        },
      };
    },
  };
}

async function planEsignDeposit(documentId: string): Promise<ChargePlan> {
  const [doc] = await db.select().from(signatureDocuments).where(eq(signatureDocuments.id, documentId));
  if (!doc) return missingPlan("esign_deposit", documentId);

  const amountCents = Math.max(MIN_CHARGE_CENTS, doc.depositAmountCents || 0);
  const paid = !!doc.depositPaidAt;
  let unavailable: string | null = null;
  if (!doc.depositEnabled || !doc.depositAmountCents || doc.depositAmountCents <= 0) {
    unavailable = "No deposit is requested on this document.";
  } else if (doc.voidedAt || doc.status === "voided") {
    unavailable = "This document has been voided.";
  }

  const label = `Deposit - ${doc.title}`.slice(0, 120);
  return {
    kind: "esign_deposit",
    targetId: doc.id,
    found: true,
    label,
    paid,
    paidAt: doc.depositPaidAt || null,
    unavailable,
    amountDueCents: paid || unavailable ? 0 : amountCents,
    // E-sign deposits carry no fee, one button, and are card only. The
    // document can be finished only once the deposit is paid, and a bank
    // transfer takes days to clear: the signer would have to come back to the
    // page to finish, so the document would sit unsigned.
    options: paid || unavailable ? [] : [{ method: "card", amountCents, baseCents: amountCents, surchargeCents: 0 }],
    legacyPaymentLinkId: doc.stripePaymentLinkId || null,
    contactEmail: null,
    contactName: null,
    pagePath: null,
    crm: { type: "signature_document", id: doc.id, url: crmUrl(`/crm/esign/${doc.id}`) },
    meta: { label },
    build() {
      return {
        description: label,
        methodTypes: ["card"],
        lineItems: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: `Deposit — ${doc.title}`.slice(0, 250),
                description:
                  doc.depositMode === "percent" && doc.depositPercentage ? `${doc.depositPercentage}% deposit` : "Contract deposit",
              },
              unit_amount: amountCents,
            },
            quantity: 1,
          },
        ],
        metadata: { type: "esign_deposit", documentId: doc.id, paymentMethod: "card", surchargeAmount: "0.00" },
      };
    },
  };
}

export async function planCharge(
  kind: PaymentTargetType,
  targetId: string,
  opts: { selectedOption?: string | null } = {},
): Promise<ChargePlan> {
  if (kind === "invoice") return planInvoice(targetId);
  if (kind === "quote_deposit") return planQuoteDeposit(targetId, opts.selectedOption);
  return planEsignDeposit(targetId);
}

// ── Reading the ledger ──────────────────────────────────────────────────

export function attemptView(a: PaymentAttempt): PayAttemptView {
  const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
  return {
    id: a.id,
    confirmation: confirmationCode(a.id),
    method: a.method,
    status: a.status,
    amountCents: a.amountCents,
    baseCents: a.baseCents,
    surchargeCents: a.surchargeCents,
    createdAt: iso(a.createdAt),
    expiresAt: iso(a.expiresAt),
    paidAt: iso(a.paidAt),
    failedAt: iso(a.failedAt),
    failureReason: a.failureReason,
    pmBrand: a.pmBrand,
    pmLast4: a.pmLast4,
    duplicate: a.duplicate,
    appliedCents: a.appliedCents || 0,
    refundDueCents: a.refundDueCents,
    refundedCents: a.refundedCents,
    via: a.via,
  };
}

export async function listAttempts(kind: PaymentTargetType, targetId: string): Promise<PaymentAttempt[]> {
  return db
    .select()
    .from(paymentAttempts)
    .where(and(eq(paymentAttempts.targetType, kind), eq(paymentAttempts.targetId, targetId)))
    .orderBy(desc(paymentAttempts.createdAt));
}

async function findLiveAttempt(kind: PaymentTargetType, targetId: string): Promise<PaymentAttempt | null> {
  const [row] = await db
    .select()
    .from(paymentAttempts)
    .where(
      and(
        eq(paymentAttempts.targetType, kind),
        eq(paymentAttempts.targetId, targetId),
        inArray(paymentAttempts.status, LIVE_PAYMENT_ATTEMPT_STATUSES),
      ),
    )
    .limit(1);
  return row || null;
}

export function buildStatus(plan: ChargePlan, attempts: PaymentAttempt[]): PayStatus {
  const live = attempts.find((a) => LIVE_PAYMENT_ATTEMPT_STATUSES.includes(a.status)) || null;
  const paidBy = attempts.find((a) => a.status === "succeeded" && (a.appliedCents || 0) > 0) || null;
  const newest = attempts[0] || null;
  // The customer paid online when nothing (or less) was owed: say so on the
  // page, so "Paid" is never the only thing they read after being charged.
  const returned = attempts.find((a) => a.duplicate || (a.refundDueCents || 0) > 0 || (a.refundedCents || 0) > 0) || null;
  const base = {
    kind: plan.kind,
    label: plan.label,
    amountDueCents: plan.amountDueCents,
    officePhone: OFFICE_PHONE,
    lastFailure: null as PayAttemptView | null,
    refund: null as PayAttemptView | null,
    progress: null as PayProgress | null,
    lastPayment: null as PayAttemptView | null,
    paidVia: null as PayStatus["paidVia"],
    paidAt: null as string | null,
    message: null as string | null,
    options: [] as PayOption[],
    attempt: null as PayAttemptView | null,
  };
  base.refund = returned ? attemptView(returned) : null;
  if (plan.progress) {
    base.progress = plan.progress;
    base.lastPayment = paidBy ? attemptView(paidBy) : null;
  }

  if (plan.paid) {
    return {
      ...base,
      state: "paid",
      amountDueCents: 0,
      attempt: paidBy ? attemptView(paidBy) : null,
      paidVia: paidBy ? "online" : "office",
      paidAt: (plan.paidAt || paidBy?.paidAt || null) ? new Date((plan.paidAt || paidBy?.paidAt)!).toISOString() : null,
    };
  }
  if (live?.status === "processing") {
    return { ...base, state: "processing", attempt: attemptView(live) };
  }
  // A payment that Stripe has confirmed but that is not on the books yet
  // (the recorder is mid-flight or hit an error): never offer Pay again.
  const unapplied = attempts.find((a) => a.status === "succeeded" && !a.appliedAt);
  if (unapplied) {
    return { ...base, state: "confirming", attempt: attemptView(unapplied) };
  }
  if (!ONLINE_PAYMENTS_ENABLED) {
    return { ...base, state: "off", message: ONLINE_PAYMENTS_OFF_MESSAGE };
  }
  if (plan.unavailable) {
    return { ...base, state: "unavailable", message: plan.unavailable };
  }
  if (live?.status === "creating") {
    return { ...base, state: "confirming", attempt: attemptView(live) };
  }
  if (live?.status === "open") {
    return { ...base, state: "checkout_open", options: plan.options, attempt: attemptView(live) };
  }
  return {
    ...base,
    state: "payable",
    options: plan.options,
    lastFailure: newest && newest.status === "failed" ? attemptView(newest) : null,
  };
}

/**
 * A Proposal Builder quote that already has its invoice collects its deposit
 * THROUGH that invoice (the deposit is the invoice's first stage). Every
 * quote-side surface is pointed at the invoice, so there is one payable
 * target and the one-live-checkout rule covers both pages. Once the deposit
 * is in, the quote answers for itself again ("deposit paid").
 */
async function resolveTarget(
  kind: PaymentTargetType,
  targetId: string,
): Promise<{ kind: PaymentTargetType; targetId: string }> {
  if (kind !== "quote_deposit") return { kind, targetId };
  const [quote] = await db
    .select({ id: crmQuotes.id, quoteType: crmQuotes.quoteType, depositPaidAt: crmQuotes.depositPaidAt })
    .from(crmQuotes)
    .where(eq(crmQuotes.id, targetId));
  if (!quote || !isProgressQuote(quote) || quote.depositPaidAt) return { kind, targetId };
  const invoice = await findProgressInvoiceForQuote(quote.id);
  return invoice ? { kind: "invoice", targetId: invoice.id } : { kind, targetId };
}

/** Status from GHQ's own records (no processor call). */
export async function getPayStatus(
  kind: PaymentTargetType,
  targetId: string,
  opts: { selectedOption?: string | null } = {},
): Promise<PayStatus> {
  ({ kind, targetId } = await resolveTarget(kind, targetId));
  const plan = await planCharge(kind, targetId, opts);
  return buildStatus(plan, plan.found ? await listAttempts(kind, targetId) : []);
}

export async function getStaffView(
  kind: PaymentTargetType,
  targetId: string,
  baseUrl: string,
): Promise<PayStaffView> {
  ({ kind, targetId } = await resolveTarget(kind, targetId));
  const plan = await planCharge(kind, targetId);
  const attempts = plan.found ? await listAttempts(kind, targetId) : [];
  return {
    status: buildStatus(plan, attempts),
    payPageUrl: plan.pagePath ? `${baseUrl}${plan.pagePath}` : null,
    history: attempts.map(attemptView),
  };
}

// ── What Stripe says about a checkout ───────────────────────────────────

interface Observation {
  status: PaymentAttemptStatus;
  paymentIntentId: string | null;
  method: PaymentMethod | null;
  pmBrand: string | null;
  pmLast4: string | null;
  payerEmail: string | null;
  failureReason: string | null;
  refundedCents: number;
  amountCents: number | null;
}

function observe(session: Stripe.Checkout.Session): Observation {
  const pi = session.payment_intent && typeof session.payment_intent === "object" ? session.payment_intent : null;
  const charge = pi?.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const details: any = charge?.payment_method_details || null;

  let status: PaymentAttemptStatus;
  if (session.status === "open") status = "open";
  else if (session.status === "expired") status = "expired";
  else if (session.payment_status === "paid" || session.payment_status === "no_payment_required") {
    // Trust "paid" only when the PaymentIntent agrees (when we can see it).
    status = !pi || pi.status === "succeeded" ? "succeeded" : pi.status === "processing" ? "processing" : "failed";
  } else if (pi?.status === "succeeded") status = "succeeded";
  else if (pi?.status === "requires_payment_method" || pi?.status === "canceled") status = "failed";
  // complete + unpaid = a bank transfer that is clearing (or waiting on
  // the customer's bank verification).
  else status = "processing";

  let method: PaymentMethod | null = null;
  let pmBrand: string | null = null;
  let pmLast4: string | null = null;
  if (details?.type === "us_bank_account") {
    method = "ach";
    pmBrand = details.us_bank_account?.bank_name || null;
    pmLast4 = details.us_bank_account?.last4 || null;
  } else if (details?.type === "card") {
    method = "card";
    pmBrand = details.card?.brand || null;
    pmLast4 = details.card?.last4 || null;
  }

  return {
    status,
    paymentIntentId: pi?.id || (typeof session.payment_intent === "string" ? session.payment_intent : null),
    method,
    pmBrand,
    pmLast4,
    payerEmail: session.customer_details?.email || null,
    failureReason:
      status === "failed"
        ? (pi?.last_payment_error?.message || (charge as any)?.failure_message || "The payment was not completed").slice(0, 300)
        : null,
    refundedCents: charge?.amount_refunded || 0,
    amountCents: session.amount_total ?? null,
  };
}

async function retrieveSession(stripe: Stripe, sessionId: string): Promise<Stripe.Checkout.Session> {
  return stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent.latest_charge"] });
}

function nextCheckFor(status: PaymentAttemptStatus): Date | null {
  const now = Date.now();
  if (status === "open" || status === "creating") return new Date(now + 2 * 60_000);
  if (status === "processing") return new Date(now + 30 * 60_000);
  return null;
}

// ── The recorder ────────────────────────────────────────────────────────

/**
 * Bring one attempt in line with Stripe and, if it has been paid, put it on
 * the books exactly once. Safe to call any number of times, from anywhere.
 * Throws PayError("cannot_confirm") when Stripe can't be reached.
 */
export async function syncAttempt(attemptId: string): Promise<PaymentAttempt> {
  const [current] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, attemptId));
  if (!current) throw new PayError(404, "not_found", "Payment attempt not found");

  if (!current.providerSessionId) {
    // The checkout was never created (or its creation crashed before the link
    // was handed out). Nothing can be paid on it; free the slot after a bit.
    if (current.status === "creating" && Date.now() - new Date(current.createdAt || 0).getTime() > 2 * 60_000) {
      const [freed] = await db
        .update(paymentAttempts)
        .set({ status: "canceled", failureReason: "Checkout was never opened", nextCheckAt: null, updatedAt: new Date() })
        .where(and(eq(paymentAttempts.id, attemptId), eq(paymentAttempts.status, "creating"), isNull(paymentAttempts.providerSessionId)))
        .returning();
      return freed || current;
    }
    return current;
  }

  let obs: Observation;
  try {
    const stripe = await stripeClient();
    obs = observe(await retrieveSession(stripe, current.providerSessionId));
  } catch (err: any) {
    if (err instanceof PayError) throw err;
    if (isStripeMissing(err)) {
      // The session doesn't exist on this Stripe account, so nobody can pay it here.
      if (LIVE_PAYMENT_ATTEMPT_STATUSES.includes(current.status)) {
        const [gone] = await db
          .update(paymentAttempts)
          .set({ status: "canceled", failureReason: "Checkout not found at the processor", nextCheckAt: null, updatedAt: new Date() })
          .where(eq(paymentAttempts.id, attemptId))
          .returning();
        return gone || current;
      }
      return current;
    }
    await db
      .update(paymentAttempts)
      .set({ checkError: String(err?.message || err).slice(0, 300), lastCheckedAt: new Date() })
      .where(eq(paymentAttempts.id, attemptId));
    throw new PayError(503, "cannot_confirm", "We couldn't reach the payment processor to confirm this payment.");
  }

  const before = current;
  let after: PaymentAttempt;
  try {
    after = await db.transaction(async (tx) => {
    const [a] = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attemptId)).for("update");
    const now = new Date();

    // Stripe is the source of truth, with two guards: a recorded success is
    // never downgraded, and an attempt we already closed stays closed unless
    // Stripe says money actually moved.
    let status: PaymentAttemptStatus = a.status;
    if (a.status !== "succeeded") {
      if (obs.status === "open") status = a.status === "creating" ? "open" : a.status;
      else if (obs.status === "expired") status = a.status === "canceled" ? "canceled" : "expired";
      else status = obs.status;
    }

    const patch: Partial<PaymentAttempt> = {
      status,
      lastCheckedAt: now,
      checkError: null,
      updatedAt: now,
      nextCheckAt: nextCheckFor(status),
      providerPaymentIntentId: obs.paymentIntentId || a.providerPaymentIntentId,
      payerEmail: obs.payerEmail || a.payerEmail,
      pmBrand: obs.pmBrand || a.pmBrand,
      pmLast4: obs.pmLast4 || a.pmLast4,
      ...(obs.method ? { method: obs.method } : {}),
      refundedCents: Math.max(a.refundedCents, obs.refundedCents),
    };
    if (patch.refundedCents! > a.refundedCents && !a.refundedAt) patch.refundedAt = now;
    if (status === "failed" && !a.failedAt) {
      patch.failedAt = now;
      patch.failureReason = obs.failureReason || a.failureReason;
    }
    if (status === "succeeded" && !a.paidAt) patch.paidAt = now;

    if (status === "succeeded" && !a.appliedAt) {
      Object.assign(patch, await applyToTarget(tx, { ...a, ...patch } as PaymentAttempt));
    }

      const [updated] = await tx.update(paymentAttempts).set(patch).where(eq(paymentAttempts.id, attemptId)).returning();
      return updated;
    });
  } catch (err: any) {
    if (!isUniqueViolation(err)) throw err;
    // A closed attempt turned out to be a bank transfer still clearing while a
    // newer checkout is live. Leave it; it is recorded (and, if the target is
    // paid by then, refunded) when Stripe reports that it cleared.
    await db
      .update(paymentAttempts)
      .set({ checkError: "Clearing at the processor while another checkout is live", lastCheckedAt: new Date() })
      .where(eq(paymentAttempts.id, attemptId));
    console.warn(`[payments] attempt ${attemptId} is clearing at Stripe while another checkout is live for the same target`);
    return current;
  }

  await afterCommit(before, after).catch((err) => {
    console.error(`[payments] follow-ups failed for attempt ${attemptId}:`, err?.message || err);
  });
  const [fresh] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, attemptId));
  return fresh || after;
}

/** Find the attempt a Stripe session belongs to and sync it. Returns null
 *  when the session isn't one of ours. */
export async function syncBySessionId(sessionId: string): Promise<PaymentAttempt | null> {
  const [row] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.providerSessionId, sessionId)).limit(1);
  if (!row) return null;
  return syncAttempt(row.id);
}

async function generateDepositInvoiceNumber(tx: Tx): Promise<string> {
  const dateStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).replace(/-/g, "");
  const prefix = `DEP-${dateStr}-`;
  const todayInvoices = await tx
    .select({ invoiceNumber: crmInvoices.invoiceNumber })
    .from(crmInvoices)
    .where(sql`${crmInvoices.invoiceNumber} LIKE ${prefix + "%"}`)
    .orderBy(desc(crmInvoices.invoiceNumber))
    .limit(1);
  const lastNum = todayInvoices.length > 0 ? parseInt(todayInvoices[0].invoiceNumber.slice(-3)) || 0 : 0;
  return `${prefix}${String(lastNum + 1).padStart(3, "0")}`;
}

type ApplyPatch = Pick<PaymentAttempt, "appliedAt" | "appliedCents" | "duplicate" | "duplicateReason" | "refundDueCents">;

/** The duplicate verdict: nothing (or only part) of this payment was owed. */
function duplicatePatch(a: PaymentAttempt, appliedCents: number, reason: string, refundCents: number): ApplyPatch {
  // Refund automatically only while the payment is recent. An old payment
  // found later (a pre-fix link) may already have been settled by hand, so it
  // goes to the office for review instead.
  const recent = Date.now() - new Date(a.paidAt || a.createdAt || Date.now()).getTime() < AUTO_REFUND_WINDOW_MS;
  return {
    appliedAt: new Date(),
    appliedCents,
    duplicate: true,
    duplicateReason: reason,
    refundDueCents: recent && !a.meta?.legacy ? Math.max(0, refundCents) : 0,
  };
}

/**
 * Apply a confirmed online payment to an invoice row the caller has locked.
 * Only what is owed counts: for an ordinary invoice that is its balance, for
 * a progress invoice it is what the office has asked for so far. Anything
 * beyond that goes back to the customer with its share of the fee.
 */
async function applyToInvoiceRow(tx: Tx, a: PaymentAttempt, invoice: CrmInvoice, now: Date): Promise<ApplyPatch> {
  const clean: ApplyPatch = { appliedAt: now, appliedCents: a.baseCents, duplicate: false, duplicateReason: null, refundDueCents: 0 };
  if (invoice.status === "void") return duplicatePatch(a, 0, "voided", a.amountCents);

  const balanceCents = invoiceBalanceCents(invoice);
  if (balanceCents <= 0) return duplicatePatch(a, 0, "already_paid", a.amountCents);
  const progress = await getInvoiceProgress(invoice, tx);
  const owedCents = progress ? Math.min(balanceCents, progress.dueNowCents) : balanceCents;
  // A stage that was paid another way, or whose request the office took
  // back, while this payment was in flight: none of it is owed right now.
  if (owedCents <= 0) return duplicatePatch(a, 0, "not_due", a.amountCents);

  // Normally the whole payment is owed. If part of it was paid another way
  // while this one was in flight, apply what is owed and send the rest (with
  // its share of the fee) back.
  const appliedCents = Math.min(a.baseCents, owedCents);
  const excessCents = a.baseCents - appliedCents;
  const feeKeptCents = excessCents > 0 ? Math.round((a.surchargeCents * appliedCents) / a.baseCents) : a.surchargeCents;
  const feeReturnedCents = a.surchargeCents - feeKeptCents;

  if (feeKeptCents > 0) {
    await tx.insert(crmInvoiceLineItems).values({
      invoiceId: invoice.id,
      description: a.method === "ach" ? "Bank transfer convenience fee" : "Card payment convenience fee (3%)",
      lineType: "part",
      quantity: "1",
      unitPrice: dollars(feeKeptCents),
      lineTotal: dollars(feeKeptCents),
      sortOrder: 999,
    });
  }
  const newBalanceCents = balanceCents - appliedCents;
  const fullyPaid = newBalanceCents <= 0;
  await tx
    .update(crmInvoices)
    .set({
      status: fullyPaid ? "paid" : "partial",
      ...(feeKeptCents > 0
        ? {
            subtotal: dollars(toCents(invoice.subtotal) + feeKeptCents),
            total: dollars(toCents(invoice.total) + feeKeptCents),
          }
        : {}),
      amountPaid: dollars(toCents(invoice.amountPaid) + appliedCents + feeKeptCents),
      balanceDue: dollars(Math.max(0, newBalanceCents)),
      paidAt: fullyPaid ? now : invoice.paidAt,
      paymentMethod: a.method === "ach" ? "bank_transfer" : "credit_card",
      paymentReference: a.providerPaymentIntentId || confirmationCode(a.id),
      updatedAt: now,
    })
    .where(eq(crmInvoices.id, invoice.id));
  await tx.insert(crmPayments).values({
    invoiceId: invoice.id,
    provider: "stripe",
    amount: dollars(appliedCents + feeKeptCents),
    status: "completed",
    providerPaymentId: a.providerPaymentIntentId,
    notes: `Online ${a.method === "ach" ? "bank transfer" : "card payment"} ${confirmationCode(a.id)}`,
  });

  if (excessCents > 0) return duplicatePatch(a, appliedCents, "overpaid", excessCents + feeReturnedCents);
  return { ...clean, appliedCents };
}

/**
 * A deposit paid from the quote page of a Proposal Builder quote. It is the
 * first stage of the job's ONE invoice: the invoice (and the project) is
 * created here if the quote wasn't accepted before, and the payment goes on
 * it like any other stage payment. No separate deposit invoice.
 */
async function applyDepositToProgressInvoice(tx: Tx, a: PaymentAttempt, quote: CrmQuote, now: Date): Promise<ApplyPatch> {
  const selectedOption = a.meta?.selectedOption || null;
  let invoice = await findProgressInvoiceForQuote(quote.id, tx, true);
  if (!invoice) {
    invoice = await createProgressInvoice(tx, quote, {
      selectedOption,
      depositBaseCents: a.baseCents,
      depositPct: a.meta?.depositPercentage || (await getDepositPercentage()),
      now,
    });
  }
  const patch = await applyToInvoiceRow(tx, a, invoice, now);
  const appliedCents = patch.appliedCents || 0;
  if (appliedCents > 0) {
    // Signature was captured before payment; the deposit is what accepts it.
    const shouldAutoAccept = !!quote.signatureImage && !!quote.signerName && quote.status !== "accepted";
    await tx
      .update(crmQuotes)
      .set({
        depositAmount: dollars(appliedCents),
        depositPaidAt: now,
        depositInvoiceId: invoice.id,
        stripePaymentIntentId: a.providerPaymentIntentId,
        selectedOption: selectedOption || quote.selectedOption,
        ...(shouldAutoAccept ? { status: "accepted" as const, signedAt: now, acceptedAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(crmQuotes.id, quote.id));
  }
  return patch;
}

/**
 * Put a confirmed payment on the books. Runs inside syncAttempt's
 * transaction with the attempt row locked; locks the target row too, so two
 * payments for the same thing are always judged one after the other.
 */
async function applyToTarget(tx: Tx, a: PaymentAttempt): Promise<ApplyPatch> {
  const now = new Date();
  const clean: ApplyPatch = { appliedAt: now, appliedCents: a.baseCents, duplicate: false, duplicateReason: null, refundDueCents: 0 };

  // Money that was already fully returned never counts as a payment.
  if (a.refundedCents >= a.amountCents && a.amountCents > 0) {
    return { ...clean, appliedCents: 0, duplicateReason: "refunded_before_recording" };
  }

  if (a.targetType === "invoice") {
    const [invoice] = await tx.select().from(crmInvoices).where(eq(crmInvoices.id, a.targetId)).for("update");
    if (!invoice) return duplicatePatch(a, 0, "target_missing", a.amountCents);
    return applyToInvoiceRow(tx, a, invoice, now);
  }

  if (a.targetType === "quote_deposit") {
    const [quote] = await tx.select().from(crmQuotes).where(eq(crmQuotes.id, a.targetId)).for("update");
    if (!quote) return duplicatePatch(a, 0, "target_missing", a.amountCents);
    if (quote.depositPaidAt) return duplicatePatch(a, 0, "already_paid", a.amountCents);
    // Proposal Builder quotes get ONE invoice for the whole job; the deposit
    // is its first stage (see applyDepositToProgressInvoice).
    if (isProgressQuote(quote)) return applyDepositToProgressInvoice(tx, a, quote, now);

    const selectedOption = a.meta?.selectedOption || null;
    // Signature was captured before payment; the deposit is what accepts it.
    const shouldAutoAccept = !!quote.signatureImage && !!quote.signerName && quote.status !== "accepted";
    await tx
      .update(crmQuotes)
      .set({
        depositAmount: dollars(a.baseCents),
        depositPaidAt: now,
        stripePaymentIntentId: a.providerPaymentIntentId,
        selectedOption: selectedOption || quote.selectedOption,
        ...(shouldAutoAccept ? { status: "accepted" as const, signedAt: now, acceptedAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(crmQuotes.id, quote.id));

    // The deposit invoice, its line items and the link back to the quote are
    // written together, so a retry can never leave a half-built invoice.
    if (!quote.depositInvoiceId) {
      const depositInvoiceNumber = await generateDepositInvoiceNumber(tx);
      const description =
        selectedOption && quote.quoteMode === "options"
          ? `Deposit for ${selectedOption} - Quote #${quote.quoteNumber}`
          : `Deposit for Quote #${quote.quoteNumber}`;

      let workOrderId = quote.workOrderId || quote.jobId || null;
      if (!workOrderId && quote.projectId) {
        const [wo] = await tx
          .select({ id: crmWorkOrders.id })
          .from(crmWorkOrders)
          .where(eq(crmWorkOrders.projectId, quote.projectId))
          .orderBy(desc(crmWorkOrders.createdAt))
          .limit(1);
        workOrderId = wo?.id || null;
      }
      // "proposal" was historically used for install quotes.
      const isInstallQuote =
        quote.quoteCategory === "install" ||
        quote.quoteType === "custom_install" ||
        (quote.quoteCategory === null && quote.quoteType === "proposal");

      // Totals are the FULL charge (deposit + fee) so the books match Stripe.
      const [depositInvoice] = await tx
        .insert(crmInvoices)
        .values({
          invoiceNumber: depositInvoiceNumber,
          customerId: quote.accountId || quote.customerId || null,
          propertyId: quote.siteId || quote.propertyId || null,
          projectId: quote.projectId || null,
          workOrderId,
          quoteId: quote.id,
          status: "paid" as const,
          subtotal: dollars(a.amountCents),
          laborTotal: "0",
          total: dollars(a.amountCents),
          amountPaid: dollars(a.amountCents),
          balanceDue: "0.00",
          paidAt: now,
          paymentMethod: a.method === "ach" ? "bank_transfer" : "credit_card",
          paymentReference: a.providerPaymentIntentId || confirmationCode(a.id),
          notes: description,
          isDepositInvoice: true,
        })
        .returning();
      await tx.insert(crmInvoiceLineItems).values({
        invoiceId: depositInvoice.id,
        description,
        lineType: isInstallQuote ? "install" : "part",
        quantity: "1",
        unitPrice: dollars(a.baseCents),
        lineTotal: dollars(a.baseCents),
        sortOrder: 0,
      });
      if (a.surchargeCents > 0) {
        await tx.insert(crmInvoiceLineItems).values({
          invoiceId: depositInvoice.id,
          description: a.method === "ach" ? "Bank transfer convenience fee" : "Card payment convenience fee (3%)",
          lineType: "part",
          quantity: "1",
          unitPrice: dollars(a.surchargeCents),
          lineTotal: dollars(a.surchargeCents),
          sortOrder: 1,
        });
      }
      await tx.insert(crmPayments).values({
        invoiceId: depositInvoice.id,
        provider: "stripe",
        amount: dollars(a.amountCents),
        status: "completed",
        providerPaymentId: a.providerPaymentIntentId,
        notes: `Online deposit ${confirmationCode(a.id)}`,
      });
      await tx.update(crmQuotes).set({ depositInvoiceId: depositInvoice.id }).where(eq(crmQuotes.id, quote.id));
    }
    return clean;
  }

  // esign_deposit
  const [doc] = await tx.select().from(signatureDocuments).where(eq(signatureDocuments.id, a.targetId)).for("update");
  if (!doc) return duplicatePatch(a, 0, "target_missing", a.amountCents);
  if (doc.depositPaidAt) return duplicatePatch(a, 0, "already_paid", a.amountCents);
  await tx
    .update(signatureDocuments)
    .set({ depositPaidAt: now, depositAmountCents: a.amountCents, stripePaymentIntentId: a.providerPaymentIntentId })
    .where(eq(signatureDocuments.id, doc.id));
  return clean;
}

// ── After the books are updated ─────────────────────────────────────────

/** Atomically claim a one-time notice so concurrent callers send it once. */
async function claimNotice(attemptId: string, key: string): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE payment_attempts
    SET notices_sent = (COALESCE(notices_sent::jsonb, '[]'::jsonb) || to_jsonb(${key}::text))::json
    WHERE id = ${attemptId}
      AND NOT jsonb_exists(COALESCE(notices_sent::jsonb, '[]'::jsonb), ${key}::text)
    RETURNING id
  `);
  return rowsOf(result).length > 0;
}

async function noticeContext(a: PaymentAttempt): Promise<NoticeContext> {
  const plan = await planCharge(a.targetType, a.targetId);
  let pageUrl: string | null = plan.pagePath ? `https://${publicHost()}${plan.pagePath}` : null;
  let customerName = plan.contactName;
  let customerEmail = plan.contactEmail;
  if (a.targetType === "esign_deposit") {
    const recipients = await db
      .select()
      .from(signatureRecipients)
      .where(eq(signatureRecipients.documentId, a.targetId))
      .orderBy(asc(signatureRecipients.signingOrder));
    const payer = recipients.find((r) => a.payerEmail && r.email.toLowerCase() === a.payerEmail.toLowerCase()) || recipients[0];
    if (payer) {
      customerName = payer.name;
      customerEmail = payer.email;
      if (payer.token) pageUrl = `https://${publicHost()}/sign/${payer.token}`;
    }
  }
  // A job billed in stages: say what is still to come, so "you're all set"
  // is never read as "the whole job is paid".
  let moreToCome: string | null = null;
  let progress = plan.progress || null;
  if (!progress && a.targetType === "quote_deposit") {
    const invoice = await findProgressInvoiceForQuote(a.targetId).catch(() => null);
    progress = invoice ? await getInvoiceProgress(invoice).catch(() => null) : null;
  }
  if (progress && progress.remainingCents > 0) {
    moreToCome =
      progress.dueNowCents > 0
        ? `${centsToMoney(progress.remainingCents)} of the job price is still to be paid, and ${centsToMoney(progress.dueNowCents)} of that is due now.`
        : `${centsToMoney(progress.remainingCents)} of the job price is still to be paid. It is not due yet; we'll let you know when the next payment is due.`;
  }
  return {
    label: a.meta?.label || plan.label,
    moreToCome,
    customerName,
    customerEmail,
    pageUrl,
    crmEntityType: plan.crm.type,
    crmEntityId: plan.crm.id,
    crmUrl: plan.crm.url,
  };
}

/** Send back what wasn't owed. Idempotent at Stripe, retried by the reconciler. */
async function processRefundDue(attemptId: string): Promise<void> {
  const [a] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, attemptId));
  if (!a || !a.providerPaymentIntentId) return;
  const owed = a.refundDueCents - a.refundedCents;
  if (owed <= 0) return;
  try {
    const stripe = await stripeClient();
    const refund = await stripe.refunds.create(
      {
        payment_intent: a.providerPaymentIntentId,
        amount: owed,
        reason: "duplicate",
        metadata: { attemptId: a.id, reason: a.duplicateReason || "duplicate", source: "ghq_duplicate_guard" },
      },
      { idempotencyKey: `ghq-refund-${a.id}-${a.refundDueCents}` },
    );
    const [updated] = await db
      .update(paymentAttempts)
      .set({
        refundId: refund.id,
        refundedCents: Math.max(a.refundedCents, a.refundedCents + (refund.amount || owed)),
        refundedAt: new Date(),
        refundError: null,
        updatedAt: new Date(),
      })
      .where(and(eq(paymentAttempts.id, a.id), eq(paymentAttempts.refundedCents, a.refundedCents)))
      .returning();
    if (updated && (await claimNotice(a.id, "duplicate_refunded"))) {
      const ctx = await noticeContext(updated);
      await alertOffice(updated, "duplicate_refunded", ctx);
      await sendCustomerNotice(updated, "refunded", ctx);
    }
  } catch (err: any) {
    const tries = a.refundTries + 1;
    const [updated] = await db
      .update(paymentAttempts)
      .set({
        refundError: String(err?.message || err).slice(0, 300),
        refundTries: tries,
        // Back off: 5 min, 10, 20 ... capped at 6 hours.
        nextCheckAt: new Date(Date.now() + Math.min(6 * 60, 5 * 2 ** Math.min(tries - 1, 7)) * 60_000),
        updatedAt: new Date(),
      })
      .where(eq(paymentAttempts.id, a.id))
      .returning();
    console.error(`[payments] refund for attempt ${a.id} failed (try ${tries}):`, err?.message || err);
    if (updated && tries >= 3 && (await claimNotice(a.id, "refund_failed"))) {
      await alertOffice(updated, "refund_failed", await noticeContext(updated));
    }
  }
}

/** Follow-ups that depend on the target being updated: QuickBooks,
 *  automations, customer status, agreements, quote approval. Best-effort. */
async function runTargetFollowUps(a: PaymentAttempt): Promise<void> {
  const now = new Date();
  if (a.targetType === "invoice") {
    const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, a.targetId));
    if (!invoice) return;
    const { autoSyncInvoice, autoSyncPayment } = await import("../services/quickbooksService");
    autoSyncInvoice(invoice.id).catch(() => {});
    // Same split as applyToTarget: on an overpayment only the fee on the
    // part that was owed is kept, so the books match the invoice.
    const feeKeptCents =
      a.duplicateReason === "overpaid" && a.baseCents > 0
        ? Math.round((a.surchargeCents * (a.appliedCents || 0)) / a.baseCents)
        : a.surchargeCents;
    const paidDollars = dollars((a.appliedCents || 0) + feeKeptCents);
    autoSyncPayment(invoice.id, paidDollars).catch(() => {});
    // A progress invoice whose first stage is now covered: its quote shows
    // the deposit as received.
    if (invoice.progressBilling) await syncQuoteDepositFromInvoice(invoice.id).catch(() => {});

    if (invoice.status === "paid") {
      const { fireAutomationForCustomer } = await import("../services/automationEngine");
      fireAutomationForCustomer("invoice.paid", invoice.customerId, { type: "invoice", id: invoice.id }, { "invoice.total": Number(invoice.total) || 0 });

      if (invoice.customerId) {
        await db
          .update(crmCustomers)
          .set({ customerStatus: "customer", updatedAt: now })
          .where(and(eq(crmCustomers.id, invoice.customerId), eq(crmCustomers.customerStatus, "prospect")));
      }

      // A maintenance agreement waiting on this (its first) invoice goes live.
      const [agreement] = await db.select().from(crmAgreements).where(eq(crmAgreements.initialInvoiceId, invoice.id)).limit(1);
      if (agreement && agreement.status === "pending" && agreement.isInitialCycle) {
        await db
          .update(crmAgreements)
          .set({ status: "active", activationDate: now.toISOString().split("T")[0], isInitialCycle: false, updatedAt: now })
          .where(eq(crmAgreements.id, agreement.id));
        await db
          .update(maintenanceVisits)
          .set({ status: "cancelled", updatedAt: now })
          .where(and(eq(maintenanceVisits.agreementId, agreement.id), eq(maintenanceVisits.status, "pending")));
      }
    }
    return;
  }

  if (a.targetType === "quote_deposit") {
    const [quote] = await db.select().from(crmQuotes).where(eq(crmQuotes.id, a.targetId));
    if (!quote) return;
    const { recomputeQuoteStoredTotals } = await import("../services/quoteTotals");
    await recomputeQuoteStoredTotals(quote.id).catch(() => {});
    if (quote.status === "accepted") {
      const { notifyQuoteApproved } = await import("../services/quoteApprovalNotify");
      notifyQuoteApproved(quote.id, "deposit_paid", { approvedBy: quote.signerName, depositAmount: a.baseCents / 100 }).catch(() => {});
    }
    if (quote.depositInvoiceId) {
      const { autoSyncInvoice, autoSyncPayment } = await import("../services/quickbooksService");
      autoSyncInvoice(quote.depositInvoiceId).catch(() => {});
      // On a progress invoice only what counted is on the books (an extra
      // part, if any, was refunded with its share of the fee).
      const feeKeptCents =
        a.duplicateReason === "overpaid" && a.baseCents > 0
          ? Math.round((a.surchargeCents * (a.appliedCents || 0)) / a.baseCents)
          : a.surchargeCents;
      const keptCents = isProgressQuote(quote) ? (a.appliedCents || 0) + feeKeptCents : a.amountCents;
      if (keptCents > 0) autoSyncPayment(quote.depositInvoiceId, dollars(keptCents)).catch(() => {});
    }
  }
}

async function afterCommit(before: PaymentAttempt, after: PaymentAttempt): Promise<void> {
  if (after.status === "processing") {
    if (await claimNotice(after.id, "started")) {
      const ctx = await noticeContext(after);
      await alertOffice(after, "started", ctx);
      await sendCustomerNotice(after, "started", ctx);
    }
    return;
  }

  if (after.status === "failed") {
    if (await claimNotice(after.id, "failed")) {
      const ctx = await noticeContext(after);
      await alertOffice(after, "failed", ctx);
      await sendCustomerNotice(after, "failed", ctx);
    }
    return;
  }

  if (after.status !== "succeeded" || !after.appliedAt) return;

  if (after.refundDueCents > after.refundedCents) await processRefundDue(after.id);

  // One-time follow-ups for the apply itself.
  const [claimed] = await db
    .update(paymentAttempts)
    .set({ sideEffectsAt: new Date() })
    .where(and(eq(paymentAttempts.id, after.id), isNull(paymentAttempts.sideEffectsAt)))
    .returning();
  if (claimed) {
    const ctx = await noticeContext(claimed);
    if ((claimed.appliedCents || 0) > 0) {
      await runTargetFollowUps(claimed).catch((err) =>
        console.error(`[payments] target follow-ups failed for ${claimed.id}:`, err?.message || err),
      );
      await alertOffice(claimed, "paid", ctx);
      // An old payment discovered later is news for the office, not the customer.
      if (!claimed.meta?.legacy) await sendCustomerNotice(claimed, "paid", ctx);
    }
    // A duplicate that is NOT being refunded automatically needs a person.
    if (claimed.duplicate && claimed.refundDueCents === 0 && claimed.refundedCents < claimed.amountCents) {
      if (await claimNotice(claimed.id, "duplicate_review")) await alertOffice(claimed, "duplicate_review", ctx);
    }
  }

  // A refund somebody issued in Stripe that GHQ didn't ask for.
  const unexpectedRefund = after.refundedCents > before.refundedCents && after.refundedCents > after.refundDueCents;
  if (unexpectedRefund && (after.appliedCents || 0) > 0 && (await claimNotice(after.id, `refund_seen_${after.refundedCents}`))) {
    await alertOffice(after, "refund_seen", await noticeContext(after));
  }
}

// ── Issuing a checkout ──────────────────────────────────────────────────

export interface IssueInput {
  kind: PaymentTargetType;
  targetId: string;
  method: PaymentMethod;
  via: string;
  createdById?: string | null;
  /** Absolute URL of the GHQ page the customer returns to. */
  returnUrl: string;
  selectedOption?: string | null;
  payerEmail?: string | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function expireAtStripe(a: PaymentAttempt): Promise<PaymentAttempt> {
  if (a.providerSessionId) {
    try {
      const stripe = await stripeClient();
      await stripe.checkout.sessions.expire(a.providerSessionId);
    } catch (err: any) {
      if (err instanceof PayError) throw err;
      // Already complete or already expired: the sync below tells us which.
    }
  }
  return syncAttempt(a.id);
}

/**
 * Old reusable Payment Links (pre-fix) could be paid without GHQ ever
 * hearing about it, bank transfers especially. Before the first new checkout
 * for a target that once had such a link, ask Stripe whether it was paid.
 */
async function adoptLegacyLinkPayments(plan: ChargePlan): Promise<void> {
  if (!plan.legacyPaymentLinkId) return;
  let sessions: Stripe.Checkout.Session[];
  try {
    const stripe = await stripeClient();
    const list = await stripe.checkout.sessions.list({ payment_link: plan.legacyPaymentLinkId, limit: 100 });
    sessions = list.data.filter((s) => s.status === "complete");
  } catch (err: any) {
    if (err instanceof PayError) throw err;
    if (isStripeMissing(err) || err?.type === "StripeInvalidRequestError") return; // link from another Stripe account
    throw new PayError(503, "cannot_confirm", "We couldn't reach the payment processor to check for an earlier payment.");
  }
  for (const session of sessions) {
    const adopted = await adoptLegacySession(session, { kind: plan.kind, targetId: plan.targetId });
    if (adopted) await syncAttempt(adopted.id);
  }
}

/**
 * Give a completed Stripe session that predates the ledger (or came from an
 * old link) a ledger row, so the one recorder can judge it like any other.
 */
export async function adoptLegacySession(
  session: Stripe.Checkout.Session,
  hint?: { kind: PaymentTargetType; targetId: string },
): Promise<PaymentAttempt | null> {
  const [existing] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.providerSessionId, session.id)).limit(1);
  if (existing) return existing;
  if (session.status !== "complete") return null;

  let md: Record<string, string> = (session.metadata || {}) as Record<string, string>;
  const linkId = typeof session.payment_link === "string" ? session.payment_link : session.payment_link?.id || null;
  if (!md.type && linkId) {
    try {
      const stripe = await stripeClient();
      md = ((await stripe.paymentLinks.retrieve(linkId)).metadata || {}) as Record<string, string>;
    } catch {
      /* fall through to the hint */
    }
  }
  let kind: PaymentTargetType | null = hint?.kind || null;
  let targetId: string | null = hint?.targetId || null;
  if (!kind || !targetId) {
    if (md.type === "invoice_payment" && md.invoiceId) [kind, targetId] = ["invoice", md.invoiceId];
    else if (md.type === "quote_deposit" && md.quoteId) [kind, targetId] = ["quote_deposit", md.quoteId];
    else if (md.type === "esign_deposit" && md.documentId) [kind, targetId] = ["esign_deposit", md.documentId];
  }
  if (!kind || !targetId) return null;

  const stripe = await stripeClient();
  const full = await retrieveSession(stripe, session.id);
  const obs = observe(full);
  const amountCents = full.amount_total || 0;
  let baseCents = amountCents;
  if (kind === "invoice") {
    baseCents = Math.max(0, amountCents - toCents(md.surchargeAmount));
  } else if (kind === "quote_deposit") {
    const stated = toCents(md.baseDepositAmount);
    if (stated > 0) baseCents = Math.min(amountCents, stated);
    else {
      const [quote] = await db.select({ total: crmQuotes.total }).from(crmQuotes).where(eq(crmQuotes.id, targetId));
      const pct = parseFloat(md.depositPercentage || "0");
      const derived = pct > 0 && quote ? Math.round((parseFloat(quote.total || "0") || 0) * pct) : 0;
      if (derived > 0) baseCents = Math.min(amountCents, derived);
    }
  }
  const method: PaymentMethod = obs.method || (md.paymentMethod === "ach" ? "ach" : "card");
  const plan = await planCharge(kind, targetId);
  try {
    const [row] = await db
      .insert(paymentAttempts)
      .values({
        targetType: kind,
        targetId,
        method,
        // Inserted with what Stripe reports; syncAttempt then applies it.
        status: obs.status === "open" || obs.status === "expired" ? "canceled" : obs.status,
        amountCents,
        baseCents,
        surchargeCents: amountCents - baseCents,
        providerSessionId: full.id,
        providerPaymentIntentId: obs.paymentIntentId,
        via: "legacy",
        meta: {
          label: plan.label,
          selectedOption: md.selectedOption || null,
          legacy: Date.now() - (full.created || 0) * 1000 > AUTO_REFUND_WINDOW_MS,
          legacyPaymentLinkId: linkId,
        },
        payerEmail: obs.payerEmail,
        pmBrand: obs.pmBrand,
        pmLast4: obs.pmLast4,
        paidAt: obs.status === "succeeded" ? new Date((full.created || Date.now() / 1000) * 1000) : null,
        nextCheckAt: nextCheckFor(obs.status),
      })
      .returning();
    return row;
  } catch (err: any) {
    if (isUniqueViolation(err)) {
      // Either another caller adopted it first, or it is a bank transfer still
      // clearing while a newer checkout is live. It is picked up again when
      // Stripe reports the outcome.
      const [again] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.providerSessionId, session.id)).limit(1);
      if (!again) console.warn(`[payments] legacy session ${session.id} for ${kind} ${targetId} deferred: another checkout is live`);
      return again || null;
    }
    throw err;
  }
}

function blocked(code: NonNullable<PayCheckoutReply["code"]>, status: PayStatus, error: string): PayCheckoutReply & { httpStatus: number } {
  return { status, code, error, httpStatus: code === "cannot_confirm" || code === "off" ? 503 : code === "not_found" ? 404 : 409 };
}

/**
 * Hand out a checkout for a target, or explain why not. This is the only
 * place a checkout is created.
 */
export async function issueCheckout(input: IssueInput): Promise<PayCheckoutReply & { httpStatus: number }> {
  input = { ...input, ...(await resolveTarget(input.kind, input.targetId)) };
  const { kind, targetId, method } = input;
  const status = () => getPayStatus(kind, targetId, { selectedOption: input.selectedOption });

  if (!ONLINE_PAYMENTS_ENABLED) return blocked("off", await status(), ONLINE_PAYMENTS_OFF_MESSAGE);

  // A signed choice is held: no checkout for any other option (an old tab,
  // a second device, or a staff screen), until the office resets it.
  if (kind === "quote_deposit" && input.selectedOption) {
    const [held] = await db
      .select({
        selectionLockedAt: crmQuotes.selectionLockedAt,
        status: crmQuotes.status,
        depositPaidAt: crmQuotes.depositPaidAt,
        selectedOption: crmQuotes.selectedOption,
      })
      .from(crmQuotes)
      .where(eq(crmQuotes.id, targetId));
    if (held && isSelectionLocked(held) && (held.selectedOption || null) !== input.selectedOption) {
      return blocked("selection_locked", await status(), selectionLockedMessage(held.selectedOption || null));
    }
  }

  let plan = await planCharge(kind, targetId, { selectedOption: input.selectedOption });
  if (!plan.found) return blocked("not_found", await status(), "We couldn't find this record.");
  if (plan.paid) return blocked("already_paid", await status(), "This has already been paid. You do not need to pay again.");
  if (plan.unavailable) return { ...blocked("unavailable", await status(), plan.unavailable), httpStatus: 400 };
  const option = plan.options.find((o) => o.method === method);
  if (!option) {
    return { ...blocked("method_unavailable", await status(), "That payment method isn't available right now."), httpStatus: 400 };
  }

  try {
    // (3) Ask before issuing: settle whatever is already out there first.
    for (let round = 0; round < 3; round++) {
      let live = await findLiveAttempt(kind, targetId);
      if (!live) break;

      if (live.status === "creating" && !live.providerSessionId) {
        // Another request is creating the checkout right now (double-click,
        // two tabs). Wait for it and hand back the same one.
        for (let i = 0; i < 12 && live && live.status === "creating"; i++) {
          await sleep(500);
          live = await findLiveAttempt(kind, targetId);
        }
        if (live?.status === "creating") {
          live = await syncAttempt(live.id);
          if (live.status === "creating") {
            return blocked("busy", await status(), "Your checkout is still opening. Please try again in a moment.");
          }
        }
        if (!live || !LIVE_PAYMENT_ATTEMPT_STATUSES.includes(live.status)) continue;
      }

      const synced: PaymentAttempt = await syncAttempt(live!.id);
      if (synced.status === "succeeded") {
        return blocked("already_paid", await status(), "This has already been paid. You do not need to pay again.");
      }
      if (synced.status === "processing") {
        return blocked("processing", await status(), "A bank transfer for this is already processing. You do not need to pay again.");
      }
      if (synced.status === "open") {
        const remaining = synced.expiresAt ? new Date(synced.expiresAt).getTime() - Date.now() : 0;
        const sameThing =
          synced.method === method &&
          synced.amountCents === option.amountCents &&
          synced.baseCents === option.baseCents &&
          (synced.meta?.selectedOption || null) === (plan.meta.selectedOption || null);
        if (sameThing && synced.checkoutUrl && remaining > REUSE_MIN_REMAINING_MS) {
          // Same checkout again: it can only ever be completed once.
          return { status: await status(), url: synced.checkoutUrl, httpStatus: 200 };
        }
        const closed = await expireAtStripe(synced);
        if (closed.status === "succeeded") {
          return blocked("already_paid", await status(), "This has already been paid. You do not need to pay again.");
        }
        if (closed.status === "processing") {
          return blocked("processing", await status(), "A bank transfer for this is already processing. You do not need to pay again.");
        }
        if (closed.status === "open") {
          return blocked("cannot_confirm", await status(), "We couldn't close your earlier checkout. Please try again in a minute.");
        }
      }
      // expired / canceled / failed: nothing live any more.
    }
    if (await findLiveAttempt(kind, targetId)) {
      return blocked("busy", await status(), "Your checkout is still opening. Please try again in a moment.");
    }

    await adoptLegacyLinkPayments(plan);
    plan = await planCharge(kind, targetId, { selectedOption: input.selectedOption });
    if (plan.paid) return blocked("already_paid", await status(), "This has already been paid. You do not need to pay again.");
    const afterLegacy = await findLiveAttempt(kind, targetId);
    if (afterLegacy?.status === "processing") {
      return blocked("processing", await status(), "A bank transfer for this is already processing. You do not need to pay again.");
    }
  } catch (err: any) {
    if (err instanceof PayError) return blocked(err.code, await status(), err.message);
    throw err;
  }

  // (1) Claim the one live slot. The unique index decides any race.
  let attempt: PaymentAttempt;
  const expiresAt = new Date(Date.now() + CHECKOUT_TTL_MS);
  try {
    [attempt] = await db
      .insert(paymentAttempts)
      .values({
        targetType: kind,
        targetId,
        method,
        status: "creating",
        amountCents: option.amountCents,
        baseCents: option.baseCents,
        surchargeCents: option.surchargeCents,
        via: input.via,
        createdById: input.createdById || null,
        meta: plan.meta,
        payerEmail: input.payerEmail || null,
        expiresAt,
        nextCheckAt: nextCheckFor("creating"),
      })
      .returning();
  } catch (err: any) {
    if (isUniqueViolation(err)) {
      // Lost the race to another request for the same target: use its checkout.
      for (let i = 0; i < 12; i++) {
        await sleep(500);
        const winner = await findLiveAttempt(kind, targetId);
        if (winner?.status === "open" && winner.checkoutUrl && winner.method === method && winner.amountCents === option.amountCents) {
          return { status: await status(), url: winner.checkoutUrl, httpStatus: 200 };
        }
        if (!winner) break;
      }
      return blocked("busy", await status(), "Your checkout is already opening in another tab. Please try again in a moment.");
    }
    throw err;
  }

  // (2) A single-use checkout that expires on its own.
  let session: Stripe.Checkout.Session | null = null;
  try {
    const stripe = await stripeClient();
    const parts = plan.build(method);
    const sep = input.returnUrl.includes("?") ? "&" : "?";
    const metadata = { ...parts.metadata, attemptId: attempt.id, source: "ghq_checkout" };
    const email = (input.payerEmail || plan.contactEmail || "").trim();
    session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        payment_method_types: parts.methodTypes,
        line_items: parts.lineItems,
        client_reference_id: attempt.id,
        metadata,
        payment_intent_data: { metadata, description: parts.description },
        ...(parts.methodTypes.includes("us_bank_account")
          ? // Instant bank verification only: no multi-day micro-deposit limbo.
            { payment_method_options: { us_bank_account: { verification_method: "instant" as const } } }
          : {}),
        ...(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { customer_email: email } : {}),
        success_url: `${input.returnUrl}${sep}payment=return&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${input.returnUrl}${sep}payment=canceled`,
        expires_at: Math.floor(expiresAt.getTime() / 1000),
      },
      { idempotencyKey: `ghq-checkout-${attempt.id}` },
    );
    if (!session.url) throw new Error("The processor returned no checkout address");
    const [opened] = await db
      .update(paymentAttempts)
      .set({
        status: "open",
        providerSessionId: session.id,
        checkoutUrl: session.url,
        nextCheckAt: nextCheckFor("open"),
        updatedAt: new Date(),
      })
      .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "creating")))
      .returning();
    if (!opened) throw new Error("The checkout was closed while it was being opened");
    return { status: await status(), url: session.url, httpStatus: 200 };
  } catch (err: any) {
    // Never leave a checkout the customer can't see in a payable state.
    if (session?.id) {
      try {
        const stripe = await stripeClient();
        await stripe.checkout.sessions.expire(session.id);
      } catch {
        /* it expires on its own in 30 minutes; the URL was never handed out */
      }
    }
    await db
      .update(paymentAttempts)
      .set({
        status: "canceled",
        failureReason: `Checkout could not be opened: ${String(err?.message || err).slice(0, 200)}`,
        nextCheckAt: null,
        updatedAt: new Date(),
      })
      .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "creating")));
    console.error(`[payments] could not open a checkout for ${kind} ${targetId}:`, err?.message || err);
    const code = err instanceof PayError ? err.code : "error";
    return {
      ...blocked(code, await status(), "We couldn't open the secure checkout. You have not been charged. Please try again."),
      httpStatus: 502,
    };
  }
}

/**
 * The customer is back from checkout (or the page is polling). Sync the
 * live attempt with Stripe and report where things stand. When Stripe can't
 * be reached the answer is "confirming", never "payable".
 */
export async function confirmPayment(
  kind: PaymentTargetType,
  targetId: string,
  opts: { sessionId?: string | null; selectedOption?: string | null; includeLegacy?: boolean } = {},
): Promise<PayStatus> {
  ({ kind, targetId } = await resolveTarget(kind, targetId));
  let unsure = false;
  try {
    if (opts.includeLegacy) {
      // Staff asked "did they pay?": also look for a payment made through a
      // reusable link from before the fix, which GHQ may never have heard of.
      const plan = await planCharge(kind, targetId, { selectedOption: opts.selectedOption });
      if (plan.found && !plan.paid) await adoptLegacyLinkPayments(plan);
    }
    const attempts = await listAttempts(kind, targetId);
    const bySession = opts.sessionId ? attempts.find((a) => a.providerSessionId === opts.sessionId) : null;
    const toSync = new Map<string, PaymentAttempt>();
    if (bySession) toSync.set(bySession.id, bySession);
    for (const a of attempts) {
      if (LIVE_PAYMENT_ATTEMPT_STATUSES.includes(a.status) || (a.status === "succeeded" && !a.appliedAt)) toSync.set(a.id, a);
    }
    for (const a of Array.from(toSync.values())) await syncAttempt(a.id);
  } catch (err: any) {
    if (!(err instanceof PayError)) throw err;
    unsure = true;
  }
  const status = await getPayStatus(kind, targetId, { selectedOption: opts.selectedOption });
  if (unsure && (status.state === "payable" || status.state === "checkout_open")) {
    return { ...status, state: "confirming", options: [] };
  }
  return status;
}

/**
 * Staff are about to record a payment by hand, or void / delete the target:
 * close any checkout the customer still has open, and report anything that
 * is already paid or in flight so the caller can stop or warn.
 */
export async function closeOpenCheckouts(
  kind: PaymentTargetType,
  targetId: string,
): Promise<{ state: "none" | "closed" | "paid" | "processing" | "unsure"; attempt: PaymentAttempt | null }> {
  const live = await findLiveAttempt(kind, targetId);
  if (!live) return { state: "none", attempt: null };
  try {
    const after = live.status === "processing" ? await syncAttempt(live.id) : await expireAtStripe(live);
    if (after.status === "succeeded") return { state: "paid", attempt: after };
    if (after.status === "processing") return { state: "processing", attempt: after };
    if (LIVE_PAYMENT_ATTEMPT_STATUSES.includes(after.status)) return { state: "unsure", attempt: after };
    return { state: "closed", attempt: after };
  } catch (err: any) {
    if (err instanceof PayError) return { state: "unsure", attempt: live };
    throw err;
  }
}

// ── Stripe webhook entry ────────────────────────────────────────────────

/** Called by the webhook for every verified Stripe event. Errors propagate
 *  on purpose: Stripe retries, and the recorder is idempotent. */
export async function handleStripeEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired": {
      const session = event.data.object as Stripe.Checkout.Session;
      let [attempt] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.providerSessionId, session.id)).limit(1);
      if (!attempt) {
        // Ours, but the session id wasn't saved yet (webhook beat the insert).
        const ref = session.client_reference_id || session.metadata?.attemptId;
        if (ref && /^[0-9a-f-]{36}$/i.test(ref)) {
          [attempt] = await db
            .update(paymentAttempts)
            .set({ providerSessionId: session.id, updatedAt: new Date() })
            .where(and(eq(paymentAttempts.id, ref), isNull(paymentAttempts.providerSessionId)))
            .returning();
        }
      }
      if (!attempt && event.type !== "checkout.session.expired") {
        attempt = (await adoptLegacySession(session)) as PaymentAttempt;
      }
      if (attempt) await syncAttempt(attempt.id);
      return;
    }
    case "charge.refunded": {
      const charge = event.data.object as Stripe.Charge;
      const piId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
      if (!piId) return;
      const [attempt] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.providerPaymentIntentId, piId)).limit(1);
      if (attempt) await syncAttempt(attempt.id);
      return;
    }
    default:
      return;
  }
}

// ── Background reconciler ───────────────────────────────────────────────

let reconciling = false;

/** One pass: re-check anything live, finish follow-ups a crash interrupted,
 *  and retry refunds still owed. */
export async function reconcilePayments(): Promise<void> {
  if (reconciling || !process.env.STRIPE_KEY) return;
  reconciling = true;
  try {
    const now = new Date();
    const due = await db
      .select({ id: paymentAttempts.id })
      .from(paymentAttempts)
      .where(
        and(
          inArray(paymentAttempts.status, LIVE_PAYMENT_ATTEMPT_STATUSES),
          or(isNull(paymentAttempts.nextCheckAt), lte(paymentAttempts.nextCheckAt, now)),
        ),
      )
      .orderBy(asc(paymentAttempts.nextCheckAt))
      .limit(25);
    for (const { id } of due) {
      try {
        await syncAttempt(id);
      } catch (err: any) {
        await db
          .update(paymentAttempts)
          .set({ nextCheckAt: new Date(Date.now() + 5 * 60_000), checkError: String(err?.message || err).slice(0, 300) })
          .where(eq(paymentAttempts.id, id));
      }
    }

    // Paid at Stripe but not on the books, or on the books with follow-ups
    // never run (the process died in between).
    const stuck = await db
      .select({ id: paymentAttempts.id })
      .from(paymentAttempts)
      .where(
        and(
          eq(paymentAttempts.status, "succeeded"),
          or(isNull(paymentAttempts.appliedAt), isNull(paymentAttempts.sideEffectsAt)),
          lt(paymentAttempts.updatedAt, new Date(Date.now() - 2 * 60_000)),
          isNotNull(paymentAttempts.providerSessionId),
        ),
      )
      .limit(25);
    for (const { id } of stuck) {
      await syncAttempt(id).catch((err) => console.error(`[payments] reconcile of ${id} failed:`, err?.message || err));
    }

    const owed = await db
      .select({ id: paymentAttempts.id })
      .from(paymentAttempts)
      .where(
        and(
          eq(paymentAttempts.status, "succeeded"),
          sql`${paymentAttempts.refundDueCents} > ${paymentAttempts.refundedCents}`,
          lt(paymentAttempts.refundTries, 12),
          or(isNull(paymentAttempts.nextCheckAt), lte(paymentAttempts.nextCheckAt, now)),
        ),
      )
      .limit(25);
    for (const { id } of owed) await processRefundDue(id);
  } catch (err: any) {
    console.error("[payments] reconcile pass failed:", err?.message || err);
  } finally {
    reconciling = false;
  }
}

/** Runs whether or not online payments are switched on: a bank transfer
 *  started before a shut-off still has to land on the books. */
export function startPaymentReconciler(): void {
  if (!process.env.STRIPE_KEY) {
    console.log("[payments] STRIPE_KEY not set - reconciler not started");
    return;
  }
  setTimeout(() => void reconcilePayments(), 30_000).unref();
  setInterval(() => void reconcilePayments(), 60_000).unref();
  console.log("[payments] reconciler started (checks open checkouts and clearing bank transfers every minute)");
}
