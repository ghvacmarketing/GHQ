/**
 * The customer's choice on a quote is fixed once they sign and go to checkout.
 *
 *  - Lock: set when the first deposit checkout opens from the customer's
 *    quote page (server/payments/routes.ts). From then on the page shows the
 *    signed choice and one "continue to payment" button, and every checkout
 *    for the quote is for that option (planQuoteDeposit / issueCheckout in
 *    ./core.ts), whatever an old tab asks for.
 *  - Reset: office only. Closes any open checkout first, then clears the
 *    signature and the choice so the customer starts over from the same link.
 *    Refused once a deposit is paid or a bank transfer is in flight.
 */
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db";
import { crmQuoteLineItems, crmQuotes, projectActivities, quoteEmailLogs } from "@shared/schema";
import { OFFICE_PHONE } from "@shared/online-payments";

export class QuoteLockError extends Error {
  constructor(
    public httpStatus: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What the customer is told when an old tab asks for a different option. */
export function selectionLockedMessage(option: string | null): string {
  return option
    ? `You already chose ${option} and signed. To change your choice, please call us at ${OFFICE_PHONE}.`
    : `You already signed this quote. To make a change, please call us at ${OFFICE_PHONE}.`;
}

/** True while the signed choice is held: locked, and not yet accepted or paid. */
export function isSelectionLocked(quote: {
  selectionLockedAt?: Date | string | null;
  status?: string | null;
  depositPaidAt?: Date | string | null;
}): boolean {
  return !!quote.selectionLockedAt && !quote.depositPaidAt && !["accepted", "converted"].includes(quote.status || "");
}

/** The option tags of a multi-option quote (empty for a single-price quote). */
export async function quoteOptionTags(quoteId: string): Promise<string[]> {
  const rows = await db
    .select({ optionTag: crmQuoteLineItems.optionTag })
    .from(crmQuoteLineItems)
    .where(eq(crmQuoteLineItems.quoteId, quoteId));
  return Array.from(new Set(rows.map((r) => r.optionTag).filter((t): t is string => !!t)));
}

/**
 * Hold the customer to the option their checkout was opened for. The first
 * lock wins: a second tab that got here a moment later changes nothing.
 */
export async function lockQuoteSelection(quoteId: string, option: string | null): Promise<void> {
  await db
    .update(crmQuotes)
    .set({ selectionLockedAt: new Date(), ...(option ? { selectedOption: option } : {}) })
    .where(and(eq(crmQuotes.id, quoteId), isNull(crmQuotes.selectionLockedAt)));
}

export interface ResetResult {
  reset: boolean;
  closedCheckout: boolean;
}

/**
 * Office only: let the customer choose and sign again. Nothing changes unless
 * the processor confirms no payment is in progress.
 */
export async function resetQuoteSelection(
  quoteId: string,
  by: { id: string | null; name: string | null },
): Promise<ResetResult> {
  const [quote] = await db.select().from(crmQuotes).where(eq(crmQuotes.id, quoteId));
  if (!quote) throw new QuoteLockError(404, "not_found", "Quote not found.");
  if (quote.depositPaidAt) {
    throw new QuoteLockError(409, "deposit_paid", "The deposit on this quote is already paid, so the customer's choice can't be reset.");
  }
  if (["accepted", "converted"].includes(quote.status || "")) {
    throw new QuoteLockError(409, "accepted", "This quote is already accepted, so there is nothing to reset.");
  }
  if (!quote.selectionLockedAt && !quote.signatureImage) return { reset: false, closedCheckout: false };

  const { closeOpenCheckouts } = await import("./core");
  const settle = async (): Promise<boolean> => {
    const online = await closeOpenCheckouts("quote_deposit", quoteId);
    if (online.state === "paid") {
      throw new QuoteLockError(409, "deposit_paid", "The customer's deposit just went through, so their choice can't be reset.");
    }
    if (online.state === "processing") {
      throw new QuoteLockError(409, "payment_in_flight", "A bank transfer for this deposit is processing. Wait until it clears or fails.");
    }
    if (online.state === "unsure") {
      throw new QuoteLockError(
        503,
        "cannot_confirm",
        "We couldn't confirm with the payment processor whether a payment is in progress. Nothing was changed. Try again in a minute.",
      );
    }
    return online.state === "closed";
  };

  // Close what is open, clear the choice, then close again: a checkout the
  // customer opened in between was for the old choice and must not survive.
  let closedCheckout = await settle();
  const cleared = await db
    .update(crmQuotes)
    .set({
      selectionLockedAt: null,
      signatureImage: null,
      signerName: null,
      signerIp: null,
      selectedOption: null,
      updatedAt: new Date(),
    })
    .where(and(eq(crmQuotes.id, quoteId), isNull(crmQuotes.depositPaidAt)))
    .returning({ id: crmQuotes.id });
  if (!cleared.length) {
    throw new QuoteLockError(409, "deposit_paid", "The deposit on this quote was just paid, so the customer's choice can't be reset.");
  }
  closedCheckout = (await settle()) || closedCheckout;

  const who = by.name || "the office";
  const what = quote.selectedOption
    ? `The customer's choice (${quote.selectedOption}) and signature were cleared by ${who}.`
    : `The customer's signature was cleared by ${who}.`;
  const detail = `${what}${closedCheckout ? " The open checkout was closed." : ""} The customer can choose and sign again from the same quote link.`;
  try {
    await db.insert(quoteEmailLogs).values({
      quoteId: quote.id,
      direction: "system",
      fromEmail: "system",
      recipientEmail: quote.customerEmail || "",
      recipientName: quote.signerName || quote.customerName || "",
      subject: `Quote ${quote.quoteNumber} - Customer's selection reset`,
      textContent: detail,
      status: "sent",
      isManual: false,
      personalMessage: JSON.stringify({
        eventType: "selection_reset",
        previousOption: quote.selectedOption || null,
        resetById: by.id,
        resetAt: new Date().toISOString(),
      }),
    });
    if (quote.projectId) {
      await db.insert(projectActivities).values({
        projectId: quote.projectId,
        userId: by.id,
        activityType: "quote_selection_reset",
        title: `Quote #${quote.quoteNumber}: customer's selection reset`,
        description: detail,
        metadata: { quoteId: quote.id, previousOption: quote.selectedOption || null },
      } as any);
    }
  } catch (err) {
    // The reset itself is done; a missing log line must not undo it.
    console.error("[payments] could not log selection reset:", err);
  }

  return { reset: true, closedCheckout };
}
