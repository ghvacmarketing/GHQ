// What a pay page needs to know about one payable thing (an invoice, a quote
// deposit or an e-sign deposit). Built on the server by
// server/payments/core.ts and rendered by the shared status panel on every
// customer page (client/src/components/payments/payment-status-panel.tsx).
//
// The page never decides for itself whether a Pay button is safe to show:
// it shows one only when the server says state === "payable" (or
// "checkout_open", where the button resumes the SAME single-use checkout).

import type { PaymentMethod } from "./payment-fees";

export type PayKind = "invoice" | "quote_deposit" | "esign_deposit";

export type PayState =
  /** Online payments are switched off (shared/online-payments.ts). */
  | "off"
  /** Nothing to pay online here (draft, void, no balance, not eligible). */
  | "unavailable"
  /** Nothing in flight: show the Pay buttons. */
  | "payable"
  /** A single-use checkout is open. Its button resumes that same checkout. */
  | "checkout_open"
  /** We could not confirm with the processor yet. No Pay buttons. */
  | "confirming"
  /** A bank transfer was submitted and is clearing (3-5 business days). */
  | "processing"
  /** Paid. No Pay buttons, ever. */
  | "paid";

export interface PayAttemptView {
  id: string;
  /** Short reference a customer can read out on the phone, e.g. "GH-4F2A91C0". */
  confirmation: string;
  method: PaymentMethod;
  status: "creating" | "open" | "processing" | "succeeded" | "failed" | "expired" | "canceled";
  amountCents: number;
  baseCents: number;
  surchargeCents: number;
  createdAt: string | null;
  expiresAt: string | null;
  paidAt: string | null;
  failedAt: string | null;
  failureReason: string | null;
  pmBrand: string | null;
  pmLast4: string | null;
  duplicate: boolean;
  /** How much of this payment counted toward what was owed (before any fee). */
  appliedCents: number;
  refundDueCents: number;
  refundedCents: number;
  via: string;
}

/** Stripe words bank-transfer failures for the business ("The customer's
 *  account has insufficient funds…"). The customer reads the pay page and
 *  the failure email, so say it to them. No trailing period. */
export function failureForCustomer(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const s = reason.trim().replace(/[.\s]+$/, "");
  if (!s) return null;
  if (/notified their bank/i.test(s)) return "Your bank reports that this payment was not authorized";
  return s
    .replace(/\bThe customer has\b/g, "You have")
    .replace(/\bthe customer has\b/g, "you have")
    .replace(/\bThe customer's\b/g, "Your")
    .replace(/\bthe customer's\b/g, "your")
    .replace(/\bThe customer\b/g, "You")
    .replace(/\bthe customer\b/g, "you");
}

/** What GHQ kept of a payment once any refund is taken off. */
export function netPaidCents(a: Pick<PayAttemptView, "amountCents" | "refundDueCents" | "refundedCents">): number {
  return Math.max(0, a.amountCents - Math.max(a.refundedCents || 0, a.refundDueCents || 0));
}

export interface PayOption {
  method: PaymentMethod;
  /** What the customer is charged with this method (base + fee), in cents. */
  amountCents: number;
  baseCents: number;
  surchargeCents: number;
}

/** One slice of a progress invoice's payment schedule. */
export interface PayStageView {
  id: string;
  name: string;
  amountCents: number;
  /** Share of the job price, to one decimal (50, 33.3, ...). */
  percent: number;
  /** How much of this stage the payments so far have covered. */
  paidCents: number;
  /** paid = fully covered; due = the office asked for it; upcoming = not yet. */
  state: "paid" | "due" | "upcoming";
  requestedAt: string | null;
  /** The required deposit: fixed, the office can't change or remove it. */
  locked: boolean;
}

/** Where a progress invoice stands. Fees are never part of these numbers. */
export interface PayProgress {
  jobTotalCents: number;
  paidCents: number;
  remainingCents: number;
  /** What the customer is being asked for right now (0 = nothing is due). */
  dueNowCents: number;
  /** Names of the stages that make up dueNowCents, e.g. "Equipment delivered". */
  dueLabel: string | null;
  stages: PayStageView[];
}

/**
 * Work out a schedule from its stages and the invoice's balance. Payments
 * fill the stages in order, whatever way they were made, so a stage is paid
 * exactly when the money received reaches it.
 */
export function buildPayProgress(
  stages: Array<{ id: string; name: string; amountCents: number; requestedAt: Date | string | null; isDeposit?: boolean | null }>,
  balanceCents: number,
): PayProgress {
  const jobTotalCents = stages.reduce((sum, s) => sum + Math.max(0, s.amountCents), 0);
  const paidCents = Math.min(jobTotalCents, Math.max(0, jobTotalCents - Math.max(0, balanceCents)));
  let running = 0;
  let dueThroughCents = 0;
  const dueNames: string[] = [];
  // Stages are collected in order: asking for one asks for every unpaid
  // stage before it, so what is shown as due always matches what is charged.
  let lastRequested = -1;
  stages.forEach((s, i) => {
    if (s.requestedAt) lastRequested = i;
  });
  const views: PayStageView[] = stages.map((s, i) => {
    const amount = Math.max(0, s.amountCents);
    const start = running;
    running += amount;
    const stagePaid = Math.min(amount, Math.max(0, paidCents - start));
    const fullyPaid = stagePaid >= amount;
    const requested = i <= lastRequested;
    if (requested) dueThroughCents = running;
    if (requested && !fullyPaid) dueNames.push(s.name);
    return {
      id: s.id,
      name: s.name,
      amountCents: amount,
      percent: jobTotalCents > 0 ? Math.round((amount / jobTotalCents) * 1000) / 10 : 0,
      paidCents: stagePaid,
      state: fullyPaid ? "paid" : requested ? "due" : "upcoming",
      requestedAt: s.requestedAt ? new Date(s.requestedAt).toISOString() : null,
      locked: !!s.isDeposit,
    };
  });
  const dueNowCents = Math.max(0, dueThroughCents - paidCents);
  return {
    jobTotalCents,
    paidCents,
    remainingCents: jobTotalCents - paidCents,
    dueNowCents,
    dueLabel: dueNowCents > 0 && dueNames.length ? dueNames.join(" + ") : null,
    stages: views,
  };
}

export interface PayStatus {
  kind: PayKind;
  state: PayState;
  /** "Invoice #1042", "Deposit for Quote #Q-118", ... */
  label: string;
  /** Why it is unavailable / off, in customer words. */
  message: string | null;
  /** What is owed right now through this page, before any fee, in cents. */
  amountDueCents: number;
  /** Methods the customer may choose (empty unless payable / checkout_open). */
  options: PayOption[];
  /** The live attempt, or the one that paid it. */
  attempt: PayAttemptView | null;
  /** Most recent failed attempt while the target is still unpaid. */
  lastFailure: PayAttemptView | null;
  /** An online payment that was not needed (this was already paid another
   *  way, or more was paid than was owed) and is being returned. */
  refund: PayAttemptView | null;
  /** "online" = paid through GHQ's checkout; "office" = recorded by staff. */
  paidVia: "online" | "office" | null;
  paidAt: string | null;
  officePhone: string;
  /** Progress invoices only: the payment schedule and where it stands. */
  progress?: PayProgress | null;
  /** Progress invoices only: the most recent online payment that counted,
   *  so the page can confirm it while later stages are still to come. */
  lastPayment?: PayAttemptView | null;
}

/** Reply to "start a checkout". `url` is present only when one was issued or
 *  resumed; otherwise `status` says why not (already paid, processing, ...). */
export interface PayCheckoutReply {
  status: PayStatus;
  url?: string;
  code?:
    | "off"
    | "already_paid"
    | "processing"
    | "unavailable"
    | "method_unavailable"
    | "cannot_confirm"
    | "busy"
    | "signature_required"
    | "selection_locked"
    | "not_found"
    | "error";
  error?: string;
}

/** Staff view: the status plus the full history for the payment panel. */
export interface PayStaffView {
  status: PayStatus;
  /** The GHQ page to send a customer (never a direct processor link). */
  payPageUrl: string | null;
  history: PayAttemptView[];
}

export function confirmationCode(attemptId: string): string {
  return "GH-" + attemptId.replace(/-/g, "").slice(0, 8).toUpperCase();
}

export function centsToMoney(cents: number): string {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

/** "Visa ending 4242" / "Bank account ending 6789" / "Card" / "Bank transfer". */
export function paymentMethodLabel(a: Pick<PayAttemptView, "method" | "pmBrand" | "pmLast4">): string {
  if (a.method === "ach") {
    return a.pmLast4 ? `${a.pmBrand || "Bank account"} ending ${a.pmLast4}` : "Bank transfer";
  }
  const brand = a.pmBrand ? a.pmBrand.charAt(0).toUpperCase() + a.pmBrand.slice(1) : "Card";
  return a.pmLast4 ? `${brand} ending ${a.pmLast4}` : brand;
}

/** One short staff-facing chip per state. */
export function payStateChip(status: Pick<PayStatus, "state" | "attempt" | "lastFailure" | "paidVia">): {
  label: string;
  tone: "neutral" | "info" | "success" | "warning" | "danger";
} | null {
  switch (status.state) {
    case "checkout_open":
      return { label: "Checkout open", tone: "info" };
    case "confirming":
      return { label: "Confirming payment", tone: "info" };
    case "processing":
      return { label: "Bank transfer processing", tone: "warning" };
    case "paid":
      return status.paidVia === "online" ? { label: "Paid online", tone: "success" } : null;
    case "payable":
      return status.lastFailure ? { label: "Online payment failed", tone: "danger" } : null;
    default:
      return null;
  }
}
