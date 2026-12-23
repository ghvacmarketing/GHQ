/**
 * Progress invoices: ONE invoice for an accepted Proposal Builder quote,
 * collected in stages.
 *
 *  - When the quote is accepted (deposit paid online, marked accepted by the
 *    office, or signed in person) GHQ creates a project for the job and one
 *    invoice for the full job price, linked to that project.
 *  - The invoice carries a payment schedule (crm_invoice_stages). It starts
 *    as "Deposit" + "Remaining balance"; the office splits, renames and
 *    requests stages by hand.
 *  - Only what the office has REQUESTED can be paid online. The amount comes
 *    from planInvoice in ./core.ts, so every guard there (one live checkout,
 *    single-use sessions, one recorder) applies to a stage unchanged.
 *  - Whether a stage is paid is derived from the invoice balance
 *    (buildPayProgress), never stored, so cash, checks and online payments
 *    all move the schedule the same way.
 */
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "../db";
import {
  crmInvoiceLineItems,
  crmInvoiceStages,
  crmInvoices,
  crmProjects,
  crmQuoteLineItems,
  crmQuotes,
  crmWorkOrders,
  installPlanBlocks,
  projectActivities,
  type CrmInvoice,
  type CrmInvoiceStage,
  type CrmQuote,
} from "@shared/schema";
import { buildPayProgress, centsToMoney, type PayProgress } from "@shared/payment-status";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Dbx = Tx | typeof db;

const toCents = (v: unknown): number => Math.round((parseFloat(String(v ?? "0")) || 0) * 100);
const dollars = (cents: number): string => (cents / 100).toFixed(2);

/** Quote types that get one progress invoice instead of a deposit invoice. */
export const PROGRESS_QUOTE_TYPES = ["proposal"];

export function isProgressQuote(quote: { quoteType?: string | null }): boolean {
  return PROGRESS_QUOTE_TYPES.includes((quote.quoteType || "").toLowerCase());
}

export class StageError extends Error {
  constructor(
    public httpStatus: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

// ── Reading ─────────────────────────────────────────────────────────────

export async function listStages(invoiceId: string, dbx: Dbx = db): Promise<CrmInvoiceStage[]> {
  return dbx
    .select()
    .from(crmInvoiceStages)
    .where(eq(crmInvoiceStages.invoiceId, invoiceId))
    .orderBy(asc(crmInvoiceStages.sortOrder), asc(crmInvoiceStages.createdAt));
}

/** Job money still owed. Card fees are paid the moment they are added, so
 *  the balance never contains a fee. */
export function invoiceBalanceCents(invoice: Pick<CrmInvoice, "status" | "balanceDue" | "total">): number {
  if (invoice.status === "paid") return 0;
  return Math.max(0, toCents(invoice.balanceDue?.toString() || invoice.total?.toString() || "0"));
}

/** The schedule and where it stands, or null for an ordinary invoice. */
export async function getInvoiceProgress(invoice: CrmInvoice, dbx: Dbx = db): Promise<PayProgress | null> {
  if (!invoice.progressBilling) return null;
  const stages = await listStages(invoice.id, dbx);
  if (!stages.length) return null;
  return buildPayProgress(stages, invoiceBalanceCents(invoice));
}

/** The one live progress invoice for a quote (a voided one doesn't count). */
export async function findProgressInvoiceForQuote(
  quoteId: string,
  dbx: Dbx = db,
  lock = false,
): Promise<CrmInvoice | null> {
  const query = dbx
    .select()
    .from(crmInvoices)
    .where(and(eq(crmInvoices.quoteId, quoteId), eq(crmInvoices.progressBilling, true), ne(crmInvoices.status, "void")))
    .orderBy(desc(crmInvoices.createdAt))
    .limit(1);
  const [invoice] = lock ? await query.for("update") : await query;
  return invoice || null;
}

// ── Creating the project and the invoice ────────────────────────────────

async function nextInvoiceNumber(tx: Tx): Promise<string> {
  const dateStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).replace(/-/g, "");
  const prefix = `INV-${dateStr}-`;
  const [last] = await tx
    .select({ invoiceNumber: crmInvoices.invoiceNumber })
    .from(crmInvoices)
    .where(sql`${crmInvoices.invoiceNumber} LIKE ${prefix + "%"}`)
    .orderBy(desc(crmInvoices.invoiceNumber))
    .limit(1);
  const lastSeq = last?.invoiceNumber ? parseInt(last.invoiceNumber.split("-").pop() || "0", 10) || 0 : 0;
  return `${prefix}${String(lastSeq + 1).padStart(3, "0")}`;
}

/**
 * The project for a sold quote. Reuses the quote's own project, or the one an
 * Install Planner block for this quote already points at, before creating a
 * new one, so a job never ends up with two projects.
 */
async function ensureProjectForQuote(
  tx: Tx,
  quote: CrmQuote,
  jobTotalCents: number,
  now: Date,
  userId: string | null,
): Promise<string> {
  let projectId: string | null = null;

  const candidates: string[] = [];
  if (quote.projectId) candidates.push(quote.projectId);
  const blocks = await tx
    .select({ id: installPlanBlocks.id, projectId: installPlanBlocks.projectId })
    .from(installPlanBlocks)
    .where(eq(installPlanBlocks.quoteId, quote.id));
  for (const b of blocks) if (b.projectId) candidates.push(b.projectId);
  // The quote's work order may already sit on a project.
  if (quote.workOrderId) {
    const [wo] = await tx
      .select({ projectId: crmWorkOrders.projectId })
      .from(crmWorkOrders)
      .where(eq(crmWorkOrders.id, quote.workOrderId));
    if (wo?.projectId) candidates.push(wo.projectId);
  }
  // A project the office made by hand for this job but never linked to the
  // quote: the customer's one open project with no invoice yet.
  let matchedByHand = false;
  if (!candidates.length) {
    const manual = await findOpenProjectWithoutInvoice(tx, quote);
    if (manual) {
      candidates.push(manual);
      matchedByHand = true;
    }
  }

  for (const id of candidates) {
    const [existing] = await tx.select().from(crmProjects).where(eq(crmProjects.id, id));
    if (!existing) continue;
    const set: Record<string, any> = { updatedAt: now };
    if (!existing.approvedAt) set.approvedAt = now;
    if (!existing.expectedValue) set.expectedValue = dollars(jobTotalCents);
    // A still-pre-sale project moves into fulfillment, as the planner does.
    if (existing.status === "lead" || existing.status === "proposal_sent") set.status = "equipment_ordered";
    await tx.update(crmProjects).set(set).where(eq(crmProjects.id, existing.id));
    projectId = existing.id;
    break;
  }

  if (!projectId) {
    const [m] = await tx.select({ maxNum: sql<number>`COALESCE(MAX(project_number), 999)` }).from(crmProjects);
    const [created] = await tx
      .insert(crmProjects)
      .values({
        projectNumber: (Number(m?.maxNum) || 999) + 1,
        customerId: quote.customerId || quote.accountId || null,
        propertyId: quote.propertyId || quote.siteId || null,
        projectType: "INSTALL",
        status: "equipment_ordered",
        title: (quote.title || `${quote.customerName || "Customer"} - Install`).slice(0, 200),
        description: `Created when Quote #${quote.quoteNumber} was accepted.`,
        expectedValue: dollars(jobTotalCents),
        approvedAt: now,
      } as any)
      .returning();
    projectId = created.id;
  }

  // Pencilled-in planner blocks for this quote now point at the project, so
  // marking one "Sold" later links to it instead of creating a second one.
  await tx
    .update(installPlanBlocks)
    .set({ projectId, updatedAt: now })
    .where(and(eq(installPlanBlocks.quoteId, quote.id), isNull(installPlanBlocks.projectId)));

  await tx.insert(projectActivities).values({
    projectId,
    userId: userId || null,
    activityType: "quote_accepted",
    title: `Quote #${quote.quoteNumber} accepted`,
    description:
      `Job price ${centsToMoney(jobTotalCents)}. One invoice with a payment schedule was created for this project.` +
      (matchedByHand
        ? " GHQ put it on this project because it was the customer's only open project without an invoice. If that is the wrong one, use Change project on the invoice."
        : ""),
    metadata: { quoteId: quote.id, jobTotalCents, matchedByHand },
  });

  return projectId!;
}

/** Projects still being worked: anything not finished, cancelled or archived. */
const OPEN_PROJECT_STATUSES = ["lead", "proposal_sent", "equipment_ordered", "equipment_arrived", "in_progress"];

/**
 * The customer's single open project that has no invoice and no other sold
 * quote on it, or null. Two or more would be a guess, so then none is used
 * and a new project is created (the office can move the invoice afterwards).
 */
async function findOpenProjectWithoutInvoice(tx: Tx, quote: CrmQuote): Promise<string | null> {
  const customerId = quote.customerId || quote.accountId || null;
  if (!customerId) return null;
  const propertyId = quote.propertyId || quote.siteId || null;
  const open = await tx
    .select({ id: crmProjects.id, propertyId: crmProjects.propertyId })
    .from(crmProjects)
    .where(and(eq(crmProjects.customerId, customerId), inArray(crmProjects.status, OPEN_PROJECT_STATUSES as any)));
  const free: string[] = [];
  for (const p of open) {
    if (propertyId && p.propertyId && p.propertyId !== propertyId) continue;
    const [invoiced] = await tx
      .select({ id: crmInvoices.id })
      .from(crmInvoices)
      .where(and(eq(crmInvoices.projectId, p.id), ne(crmInvoices.status, "void")))
      .limit(1);
    if (invoiced) continue;
    const [sold] = await tx
      .select({ id: crmQuotes.id })
      .from(crmQuotes)
      .where(and(eq(crmQuotes.projectId, p.id), ne(crmQuotes.id, quote.id), inArray(crmQuotes.status, ["accepted", "converted"] as any)))
      .limit(1);
    if (sold) continue;
    free.push(p.id);
  }
  return free.length === 1 ? free[0] : null;
}

export interface CreateProgressOpts {
  selectedOption?: string | null;
  /** The contract deposit being paid right now, or null to plan it from the
   *  deposit percentage (accepted without an online deposit). */
  depositBaseCents?: number | null;
  depositPct: number;
  createdById?: string | null;
  now?: Date;
}

/**
 * Create the project (or reuse it) and the one invoice for an accepted
 * Proposal Builder quote, with its starting schedule: the deposit, due now,
 * and the remaining balance, not due until the office asks for it.
 * Runs inside the caller's transaction with the quote row locked.
 */
export async function createProgressInvoice(tx: Tx, quote: CrmQuote, opts: CreateProgressOpts): Promise<CrmInvoice> {
  const now = opts.now || new Date();
  const option = opts.selectedOption || quote.selectedOption || null;

  // Same rule as the deposit math (planQuoteDeposit): the chosen option's
  // lines plus the shared ones, else the quote's stored total.
  let items = await tx
    .select()
    .from(crmQuoteLineItems)
    .where(eq(crmQuoteLineItems.quoteId, quote.id))
    .orderBy(asc(crmQuoteLineItems.sortOrder));
  const sumOf = (rows: typeof items) => rows.reduce((s, i) => s + toCents(i.lineTotal), 0);
  let jobTotalCents = 0;
  if (option) {
    const optionItems = items.filter((i) => i.optionTag === option || !i.optionTag);
    if (optionItems.length > 0) {
      items = optionItems;
      jobTotalCents = sumOf(items);
    }
  }
  if (jobTotalCents <= 0) jobTotalCents = toCents(quote.total) || sumOf(items);
  if (jobTotalCents <= 0) throw new StageError(400, "no_total", "This quote has no total to invoice.");

  const projectId = await ensureProjectForQuote(tx, quote, jobTotalCents, now, opts.createdById || null);

  let workOrderId: string | null = null;
  if (quote.workOrderId) {
    const [wo] = await tx.select({ id: crmWorkOrders.id }).from(crmWorkOrders).where(eq(crmWorkOrders.id, quote.workOrderId));
    workOrderId = wo?.id || null;
  }

  const [invoice] = await tx
    .insert(crmInvoices)
    .values({
      invoiceNumber: await nextInvoiceNumber(tx),
      customerId: quote.customerId || quote.accountId || null,
      propertyId: quote.propertyId || quote.siteId || null,
      projectId,
      workOrderId,
      quoteId: quote.id,
      status: "sent" as const,
      subtotal: dollars(jobTotalCents),
      laborTotal: "0",
      total: dollars(jobTotalCents),
      amountPaid: "0.00",
      balanceDue: dollars(jobTotalCents),
      notes: `Invoice for accepted Quote #${quote.quoteNumber}${option && quote.quoteMode === "options" ? ` (${option})` : ""}`,
      createdBy: opts.createdById || null,
      progressBilling: true,
      viewToken: nanoid(8),
    })
    .returning();

  if (items.length > 0) {
    await tx.insert(crmInvoiceLineItems).values(
      items.map((item) => ({
        invoiceId: invoice.id,
        lineType: item.lineType,
        description: item.description,
        partNumber: item.partNumber,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        lineTotal: item.lineTotal,
        sortOrder: item.sortOrder,
        itemId: item.itemId,
        isDiscountLine: item.isDiscountLine,
        discountKind: item.discountKind,
      })) as any,
    );
  }

  const pct = Math.min(100, Math.max(1, opts.depositPct || 50));
  const planned = opts.depositBaseCents ?? Math.round((jobTotalCents * pct) / 100);
  const depositCents = Math.min(jobTotalCents, Math.max(0, planned));
  const stageRows: Array<{ name: string; amountCents: number; requested: boolean; isDeposit: boolean }> = [];
  if (depositCents > 0) stageRows.push({ name: `Deposit (${pct}%)`, amountCents: depositCents, requested: true, isDeposit: true });
  if (jobTotalCents - depositCents > 0) {
    // With no deposit at all the whole job is the single, due stage.
    stageRows.push({ name: "Remaining balance", amountCents: jobTotalCents - depositCents, requested: depositCents <= 0, isDeposit: false });
  }
  await tx.insert(crmInvoiceStages).values(
    stageRows.map((s, i) => ({
      invoiceId: invoice.id,
      sortOrder: i,
      name: s.name,
      amountCents: s.amountCents,
      requestedAt: s.requested ? now : null,
      requestedById: s.requested ? opts.createdById || null : null,
      isDeposit: s.isDeposit,
    })),
  );

  await tx.update(crmQuotes).set({ projectId, updatedAt: now }).where(eq(crmQuotes.id, quote.id));
  return invoice;
}

/**
 * A Proposal Builder quote was accepted without an online deposit (marked
 * accepted by the office, or signed in person): make sure its project and
 * its one invoice exist. Safe to call repeatedly. Never throws: accepting a
 * quote must not fail because of this.
 */
export async function ensureProgressInvoiceForAcceptedQuote(
  quoteId: string,
  userId: string | null,
): Promise<{ invoice: CrmInvoice; created: boolean } | null> {
  try {
    const { getDepositPercentage } = await import("./core");
    const pct = await getDepositPercentage();
    const result = await db.transaction(async (tx) => {
      const [quote] = await tx.select().from(crmQuotes).where(eq(crmQuotes.id, quoteId)).for("update");
      if (!quote || !isProgressQuote(quote) || quote.status !== "accepted") return null;
      const existing = await findProgressInvoiceForQuote(quote.id, tx, true);
      if (existing) return { invoice: existing, created: false };
      // A deposit recorded before progress invoices existed already has its
      // own deposit invoice. Leave that quote on the old flow.
      if (quote.depositPaidAt) return null;
      const invoice = await createProgressInvoice(tx, quote, { depositPct: pct, createdById: userId });
      return { invoice, created: true };
    });
    if (result?.created) {
      // The deposit now lives on the invoice: close any deposit checkout the
      // customer still has open on the quote itself.
      const { closeOpenCheckouts } = await import("./core");
      await closeOpenCheckouts("quote_deposit", quoteId).catch(() => {});
      const { autoSyncInvoice } = await import("../services/quickbooksService");
      autoSyncInvoice(result.invoice.id).catch(() => {});
    }
    return result;
  } catch (err: any) {
    console.error(`[progress] could not create the invoice for quote ${quoteId}:`, err?.message || err);
    return null;
  }
}

/**
 * Keep the quote's "deposit paid" in step with its invoice: once the first
 * stage is covered (by any kind of payment), the quote shows its deposit as
 * received. Runs after the payment is committed.
 */
export async function syncQuoteDepositFromInvoice(invoiceId: string): Promise<void> {
  const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, invoiceId));
  if (!invoice?.progressBilling || !invoice.quoteId) return;
  const progress = await getInvoiceProgress(invoice);
  const first = progress?.stages[0];
  if (!first || first.state !== "paid") return;
  await db
    .update(crmQuotes)
    .set({
      depositPaidAt: new Date(),
      depositAmount: dollars(first.amountCents),
      depositInvoiceId: invoice.id,
      updatedAt: new Date(),
    })
    .where(and(eq(crmQuotes.id, invoice.quoteId), isNull(crmQuotes.depositPaidAt)));
}

// ── Editing the schedule (office) ───────────────────────────────────────

export interface StageInput {
  name?: string;
  /** Dollars. */
  amount?: number | string | null;
  /** Percent of the job price. Used when no amount is given. */
  percent?: number | string | null;
}

const hasValue = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== "";

function centsFromInput(input: StageInput, jobTotalCents: number): number | null {
  if (hasValue(input.amount)) {
    const n = parseFloat(String(input.amount).replace(/[$,\s]/g, ""));
    if (!isFinite(n)) throw new StageError(400, "bad_amount", "Enter the amount as a number.");
    return Math.round(n * 100);
  }
  if (hasValue(input.percent)) {
    const p = parseFloat(String(input.percent).replace(/[%\s]/g, ""));
    if (!isFinite(p)) throw new StageError(400, "bad_percent", "Enter the percent as a number.");
    return Math.round((jobTotalCents * p) / 100);
  }
  return null;
}

const DEPOSIT_LOCKED_MESSAGE =
  "The required deposit is fixed. It can't be renamed, changed or removed. Plan the rest of the job in the stages after it.";

/** Nothing about a schedule may change while a payment is in flight. */
async function settleOpenCheckouts(invoiceId: string): Promise<void> {
  const { closeOpenCheckouts } = await import("./core");
  const online = await closeOpenCheckouts("invoice", invoiceId);
  if (online.state === "processing") {
    throw new StageError(409, "payment_in_flight", "A bank transfer is processing on this invoice. Change the schedule once it clears.");
  }
  if (online.state === "unsure") {
    throw new StageError(503, "cannot_confirm", "We couldn't confirm with the payment processor whether a payment is in progress. Nothing was changed. Try again in a moment.");
  }
}

async function loadForEdit(tx: Tx, invoiceId: string) {
  const [invoice] = await tx.select().from(crmInvoices).where(eq(crmInvoices.id, invoiceId)).for("update");
  if (!invoice) throw new StageError(404, "not_found", "Invoice not found.");
  if (!invoice.progressBilling) throw new StageError(400, "not_progress", "This invoice doesn't have a payment schedule.");
  if (invoice.status === "void") throw new StageError(400, "void", "This invoice has been voided.");
  if (invoice.status === "paid") throw new StageError(400, "paid", "This invoice is paid in full, so its schedule can't change.");
  const stages = await listStages(invoiceId, tx);
  if (!stages.length) throw new StageError(400, "not_progress", "This invoice doesn't have a payment schedule.");
  return { invoice, stages, progress: buildPayProgress(stages, invoiceBalanceCents(invoice)) };
}

async function currentProgress(invoiceId: string): Promise<PayProgress> {
  const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, invoiceId));
  const progress = invoice ? await getInvoiceProgress(invoice) : null;
  if (!progress) throw new StageError(404, "not_found", "Invoice not found.");
  return progress;
}

/** Add a stage in front of the last one, which gives up that amount. */
export async function addStage(invoiceId: string, input: StageInput): Promise<PayProgress> {
  const name = (input.name || "").trim();
  if (!name) throw new StageError(400, "bad_name", "Give the stage a name.");
  await settleOpenCheckouts(invoiceId);
  await db.transaction(async (tx) => {
    const { stages, progress } = await loadForEdit(tx, invoiceId);
    const cents = centsFromInput(input, progress.jobTotalCents);
    if (cents === null || cents <= 0) throw new StageError(400, "bad_amount", "Enter an amount or a percent for the stage.");
    const last = stages[stages.length - 1];
    if (last.isDeposit) {
      throw new StageError(400, "deposit_locked", "The required deposit covers the whole job, so there is nothing left to split into stages.");
    }
    if (cents >= last.amountCents) {
      throw new StageError(
        400,
        "too_much",
        `That is as much as or more than what is left in "${last.name}" (${centsToMoney(last.amountCents)}). Enter less, or rename "${last.name}" instead.`,
      );
    }
    const now = new Date();
    await tx
      .update(crmInvoiceStages)
      .set({ amountCents: last.amountCents - cents, sortOrder: last.sortOrder + 1, updatedAt: now })
      .where(eq(crmInvoiceStages.id, last.id));
    await tx.insert(crmInvoiceStages).values({
      invoiceId,
      sortOrder: last.sortOrder,
      name: name.slice(0, 80),
      amountCents: cents,
      // Carved out of money the customer was already asked for: still due.
      requestedAt: last.requestedAt,
      requestedById: last.requestedById,
      isDeposit: false,
    });
  });
  return currentProgress(invoiceId);
}

/** Rename a stage and/or change its amount; the last stage absorbs the difference. */
export async function updateStage(invoiceId: string, stageId: string, input: StageInput): Promise<PayProgress> {
  await settleOpenCheckouts(invoiceId);
  await db.transaction(async (tx) => {
    const { stages, progress } = await loadForEdit(tx, invoiceId);
    const idx = stages.findIndex((s) => s.id === stageId);
    if (idx < 0) throw new StageError(404, "not_found", "That stage no longer exists.");
    const stage = stages[idx];
    const view = progress.stages[idx];
    const last = stages[stages.length - 1];
    const now = new Date();
    if (stage.isDeposit) throw new StageError(400, "deposit_locked", DEPOSIT_LOCKED_MESSAGE);

    const set: Record<string, any> = { updatedAt: now };
    if (input.name !== undefined) {
      const name = String(input.name).trim();
      if (!name) throw new StageError(400, "bad_name", "Give the stage a name.");
      set.name = name.slice(0, 80);
    }

    const cents = centsFromInput(input, progress.jobTotalCents);
    if (cents !== null && cents !== stage.amountCents) {
      if (stage.id === last.id) {
        throw new StageError(400, "last_stage", `"${stage.name}" is always whatever is left. Change the other stages and it adjusts by itself.`);
      }
      if (view.state === "paid") throw new StageError(400, "stage_paid", "This stage is already paid, so its amount can't change.");
      if (cents <= 0) throw new StageError(400, "bad_amount", "The amount has to be more than zero.");
      if (cents < view.paidCents) {
        throw new StageError(400, "below_paid", `${centsToMoney(view.paidCents)} has already been paid toward this stage. It can't be less than that.`);
      }
      const newLast = last.amountCents - (cents - stage.amountCents);
      if (newLast <= 0) {
        throw new StageError(
          400,
          "too_much",
          `That leaves nothing for "${last.name}". This stage has to stay under ${centsToMoney(stage.amountCents + last.amountCents)} so the stages add up to the job price.`,
        );
      }
      set.amountCents = cents;
      await tx.update(crmInvoiceStages).set({ amountCents: newLast, updatedAt: now }).where(eq(crmInvoiceStages.id, last.id));
    }
    await tx.update(crmInvoiceStages).set(set).where(eq(crmInvoiceStages.id, stage.id));
  });
  return currentProgress(invoiceId);
}

/** Remove a stage; its amount goes back to the last stage. */
export async function deleteStage(invoiceId: string, stageId: string): Promise<PayProgress> {
  await settleOpenCheckouts(invoiceId);
  await db.transaction(async (tx) => {
    const { stages, progress } = await loadForEdit(tx, invoiceId);
    const idx = stages.findIndex((s) => s.id === stageId);
    if (idx < 0) throw new StageError(404, "not_found", "That stage no longer exists.");
    const stage = stages[idx];
    const last = stages[stages.length - 1];
    if (stage.isDeposit) throw new StageError(400, "deposit_locked", DEPOSIT_LOCKED_MESSAGE);
    if (stage.id === last.id) {
      throw new StageError(400, "last_stage", `"${stage.name}" holds whatever is left and can't be removed. Remove the stage before it, or rename this one.`);
    }
    if (progress.stages[idx].state === "paid") throw new StageError(400, "stage_paid", "This stage is already paid and can't be removed.");
    await tx
      .update(crmInvoiceStages)
      .set({ amountCents: last.amountCents + stage.amountCents, updatedAt: new Date() })
      .where(eq(crmInvoiceStages.id, last.id));
    await tx.delete(crmInvoiceStages).where(eq(crmInvoiceStages.id, stage.id));
  });
  return currentProgress(invoiceId);
}

/** Ask the customer for a stage (and any unpaid stage before it). */
export async function requestStage(invoiceId: string, stageId: string, userId: string | null): Promise<PayProgress> {
  await settleOpenCheckouts(invoiceId);
  await db.transaction(async (tx) => {
    const { stages, progress } = await loadForEdit(tx, invoiceId);
    const idx = stages.findIndex((s) => s.id === stageId);
    if (idx < 0) throw new StageError(404, "not_found", "That stage no longer exists.");
    if (progress.stages[idx].state === "paid") throw new StageError(400, "stage_paid", "This stage is already paid.");
    const now = new Date();
    for (let i = 0; i <= idx; i++) {
      if (stages[i].requestedAt) continue;
      await tx
        .update(crmInvoiceStages)
        .set({ requestedAt: now, requestedById: userId, updatedAt: now })
        .where(eq(crmInvoiceStages.id, stages[i].id));
    }
  });
  return currentProgress(invoiceId);
}

/** Take a request back: this stage and every later one stop being due. */
export async function cancelStageRequest(invoiceId: string, stageId: string): Promise<PayProgress> {
  await settleOpenCheckouts(invoiceId);
  await db.transaction(async (tx) => {
    const { stages, progress } = await loadForEdit(tx, invoiceId);
    const idx = stages.findIndex((s) => s.id === stageId);
    if (idx < 0) throw new StageError(404, "not_found", "That stage no longer exists.");
    if (progress.stages[idx].state === "paid") throw new StageError(400, "stage_paid", "This stage is already paid.");
    if (stages[idx].isDeposit) {
      throw new StageError(400, "deposit_locked", "The required deposit stays due until it is paid. It can't be un-requested.");
    }
    const now = new Date();
    for (let i = idx; i < stages.length; i++) {
      if (!stages[i].requestedAt || progress.stages[i].state === "paid") continue;
      await tx
        .update(crmInvoiceStages)
        .set({ requestedAt: null, requestedById: null, updatedAt: now })
        .where(eq(crmInvoiceStages.id, stages[i].id));
    }
  });
  return currentProgress(invoiceId);
}

// ── The invoice's project ───────────────────────────────────────────────

export interface ProjectChoice {
  id: string;
  projectNumber: number | null;
  title: string | null;
  status: string | null;
  current: boolean;
}

/** The customer's projects, newest first, for the "Change project" picker. */
export async function listProjectChoices(
  invoiceId: string,
): Promise<{ currentProjectId: string | null; projects: ProjectChoice[] }> {
  const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, invoiceId));
  if (!invoice) throw new StageError(404, "not_found", "Invoice not found.");
  const currentProjectId = invoice.projectId || null;
  if (!invoice.customerId) return { currentProjectId, projects: [] };
  const rows = await db
    .select({ id: crmProjects.id, projectNumber: crmProjects.projectNumber, title: crmProjects.title, status: crmProjects.status })
    .from(crmProjects)
    .where(eq(crmProjects.customerId, invoice.customerId))
    .orderBy(desc(crmProjects.createdAt))
    .limit(100);
  return {
    currentProjectId,
    projects: rows.map((r) => ({
      id: r.id,
      projectNumber: r.projectNumber ?? null,
      title: r.title ?? null,
      status: (r.status as string) ?? null,
      current: r.id === currentProjectId,
    })),
  };
}

/**
 * Put a job's one invoice on another of the customer's projects (one the
 * office made by hand, say). Its quote and any planner blocks follow, so the
 * job never ends up split across two projects.
 */
export async function moveInvoiceToProject(
  invoiceId: string,
  projectId: string,
  userId: string | null,
): Promise<{ projectId: string; moved: boolean }> {
  return db.transaction(async (tx) => {
    const [invoice] = await tx.select().from(crmInvoices).where(eq(crmInvoices.id, invoiceId)).for("update");
    if (!invoice) throw new StageError(404, "not_found", "Invoice not found.");
    if (!invoice.progressBilling) throw new StageError(400, "not_progress", "Only an invoice with a payment schedule can be moved this way.");
    if (invoice.status === "void") throw new StageError(400, "void", "This invoice has been voided.");
    const [project] = await tx.select().from(crmProjects).where(eq(crmProjects.id, projectId));
    if (!project) throw new StageError(404, "project_not_found", "That project no longer exists.");
    if (invoice.customerId && project.customerId && project.customerId !== invoice.customerId) {
      throw new StageError(400, "wrong_customer", "That project belongs to a different customer.");
    }
    if (invoice.projectId === project.id) return { projectId: project.id, moved: false };

    const fromId = invoice.projectId || null;
    const now = new Date();
    await tx.update(crmInvoices).set({ projectId: project.id, updatedAt: now }).where(eq(crmInvoices.id, invoice.id));

    let quoteNumber: string | null = null;
    if (invoice.quoteId) {
      const [q] = await tx
        .update(crmQuotes)
        .set({ projectId: project.id, updatedAt: now })
        .where(eq(crmQuotes.id, invoice.quoteId))
        .returning({ quoteNumber: crmQuotes.quoteNumber });
      quoteNumber = q?.quoteNumber ? String(q.quoteNumber) : null;
      await tx
        .update(installPlanBlocks)
        .set({ projectId: project.id, updatedAt: now })
        .where(
          and(
            eq(installPlanBlocks.quoteId, invoice.quoteId),
            fromId ? eq(installPlanBlocks.projectId, fromId) : isNull(installPlanBlocks.projectId),
          ),
        );
    }

    // The job is sold: a project still in the sales stages moves into
    // fulfillment, as it does when a quote is accepted onto it.
    const stages = await listStages(invoice.id, tx);
    const jobTotalCents = stages.reduce((sum, s) => sum + Math.max(0, s.amountCents), 0);
    const set: Record<string, any> = { updatedAt: now };
    if (!project.approvedAt) set.approvedAt = now;
    if (!project.expectedValue && jobTotalCents > 0) set.expectedValue = dollars(jobTotalCents);
    if (project.status === "lead" || project.status === "proposal_sent") set.status = "equipment_ordered";
    await tx.update(crmProjects).set(set).where(eq(crmProjects.id, project.id));

    const label = `Invoice ${invoice.invoiceNumber}${quoteNumber ? ` (Quote #${quoteNumber})` : ""}`;
    await tx.insert(projectActivities).values({
      projectId: project.id,
      userId: userId || null,
      activityType: "invoice_moved",
      title: `${label} moved to this project`,
      description: `The job's invoice and its payment schedule are now on this project.`,
      metadata: { invoiceId: invoice.id, quoteId: invoice.quoteId || null, fromProjectId: fromId },
    } as any);
    if (fromId) {
      await tx.insert(projectActivities).values({
        projectId: fromId,
        userId: userId || null,
        activityType: "invoice_moved",
        title: `${label} moved to project #${project.projectNumber}`,
        description: `The job's invoice is no longer on this project.`,
        metadata: { invoiceId: invoice.id, quoteId: invoice.quoteId || null, toProjectId: project.id },
      } as any);
    }
    return { projectId: project.id, moved: true };
  });
}

/**
 * A quote's job was put on a project somewhere else in GHQ (the Install
 * Planner's "Sold", for one): its invoice follows. Does nothing for a quote
 * that has no invoice yet; acceptance finds the project by itself.
 */
export async function syncQuoteToProject(quoteId: string, projectId: string, userId: string | null): Promise<void> {
  const invoice = await findProgressInvoiceForQuote(quoteId);
  if (!invoice || invoice.projectId === projectId) return;
  await moveInvoiceToProject(invoice.id, projectId, userId);
}

/** Staff view: the schedule for one invoice, or null if it has none. */
export async function getProgressByInvoiceId(invoiceId: string): Promise<PayProgress | null> {
  const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, invoiceId));
  if (!invoice) throw new StageError(404, "not_found", "Invoice not found.");
  return getInvoiceProgress(invoice);
}
