// HTTP surface for online payments. Every route here is a thin wrapper around
// server/payments/core.ts, which holds the rules.
//
//   Customer pages (token in the URL is the credential, as on the pages):
//     /api/public/pay/invoice/:token/{status,checkout,confirm}
//     /api/public/pay/quote/:token/{status,checkout,confirm}
//     /api/portal/pay/invoice/:id/{status,checkout,confirm}
//   Staff (CRM login required):
//     /api/crm/pay/:kind/:id            status + history + the page to send
//     /api/crm/pay/:kind/:id/checkout   take a payment on this device
//     /api/crm/pay/:kind/:id/confirm    re-check with the processor now
//   Progress invoices (payment schedule on one invoice, office only):
//     /api/crm/invoices/:id/stages                     read / add a stage
//     /api/crm/invoices/:id/stages/:stageId            rename, re-amount, remove
//     /api/crm/invoices/:id/stages/:stageId/request    ask the customer for it
//     /api/crm/invoices/:id/stages/:stageId/unrequest  take the request back
//     /api/crm/invoices/:id/project-options            the customer's projects
//     /api/crm/invoices/:id/project                    move the invoice to one
//   Signed choice on a quote (office only):
//     /api/crm/quotes/:id/reset-selection              let the customer choose again
//   E-sign deposits live with the other signing routes (server/esign-routes.ts).
//
// There is no route that returns a reusable link, and none that marks
// anything paid on the caller's say-so.

import { Router, type Request, type Response } from "express";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db";
import { crmInvoices, crmQuotes, type PaymentTargetType } from "@shared/schema";
import type { PaymentMethod } from "@shared/payment-fees";
import type { PayCheckoutReply } from "@shared/payment-status";
import { getCurrentCrmUser, requireCrmSalesOrAbove, requireCrmTechOrAbove } from "../crm-auth";
import {
  addStage,
  cancelStageRequest,
  deleteStage,
  getProgressByInvoiceId,
  listProjectChoices,
  moveInvoiceToProject,
  requestStage,
  StageError,
  updateStage,
} from "./progress";
import {
  isSelectionLocked,
  lockQuoteSelection,
  QuoteLockError,
  quoteOptionTags,
  resetQuoteSelection,
  selectionLockedMessage,
} from "./quote-lock";
import {
  confirmPayment,
  getPayStatus,
  getStaffView,
  issueCheckout,
  PayError,
  publicBaseUrl,
} from "./core";

const router = Router();

const methodOf = (req: Request): PaymentMethod => (req.body?.paymentMethod === "ach" || req.body?.method === "ach" ? "ach" : "card");
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function fail(res: Response, err: any, what: string) {
  if (err instanceof PayError) return res.status(err.httpStatus).json({ code: err.code, error: err.message });
  if (err instanceof StageError) return res.status(err.httpStatus).json({ code: err.code, error: err.message });
  if (err instanceof QuoteLockError) return res.status(err.httpStatus).json({ code: err.code, error: err.message });
  console.error(`[payments] ${what} failed:`, err);
  return res.status(500).json({ code: "error", error: "Something went wrong on our side. You have not been charged." });
}

function sendReply(res: Response, reply: PayCheckoutReply & { httpStatus: number }) {
  const { httpStatus, ...body } = reply;
  return res.status(httpStatus).json(body);
}

async function ensureInvoiceToken(invoice: { id: string; viewToken: string | null }): Promise<string> {
  if (invoice.viewToken) return invoice.viewToken;
  const { nanoid } = await import("nanoid");
  const token = nanoid(8);
  await db.update(crmInvoices).set({ viewToken: token, updatedAt: new Date() }).where(eq(crmInvoices.id, invoice.id));
  return token;
}

async function ensureQuoteToken(quote: { id: string; viewToken: string | null }): Promise<string> {
  if (quote.viewToken) return quote.viewToken;
  const { nanoid } = await import("nanoid");
  const token = nanoid(8);
  await db.update(crmQuotes).set({ viewToken: token }).where(eq(crmQuotes.id, quote.id));
  return token;
}

type QuoteCheckoutPrep =
  | { ok: true; option: string | null; held: boolean }
  | { ok: false; code: "signature_required" | "selection_locked" | "option_required"; heldOption?: string | null };

/**
 * Get a quote ready for its deposit checkout: store the customer's signature
 * and choice, or, once their choice is held (./quote-lock.ts), hold them to
 * it. signedAt is set only when the deposit actually lands, so an abandoned
 * checkout never reads as a signed quote.
 */
async function prepareQuoteCheckout(req: Request, quote: typeof crmQuotes.$inferSelect): Promise<QuoteCheckoutPrep> {
  const requested = str(req.body?.selectedOption);
  let current = quote;

  if (!isSelectionLocked(current)) {
    // A multi-option quote is signed for one option, and a real one.
    if (current.quoteMode === "options") {
      const tags = await quoteOptionTags(current.id);
      const wanted = requested || current.selectedOption || null;
      if (tags.length > 0 && (!wanted || !tags.includes(wanted))) return { ok: false, code: "option_required" };
    }
    const signatureImage = str(req.body?.signatureImage);
    const signerName = str(req.body?.signerName);
    if (!signatureImage || !signerName) {
      // Coming back to a checkout that is already open: the signature from
      // the first try is on file.
      return current.signatureImage && current.signerName
        ? { ok: true, option: requested || current.selectedOption || null, held: false }
        : { ok: false, code: "signature_required" };
    }
    const signerIp = req.ip || req.headers["x-forwarded-for"]?.toString().split(",")[0] || "unknown";
    // Only while the choice is still open: a second tab that lost the race
    // must not overwrite the signed choice.
    const saved = await db
      .update(crmQuotes)
      .set({ signatureImage, signerName, signerIp, updatedAt: new Date(), ...(requested ? { selectedOption: requested } : {}) })
      .where(and(eq(crmQuotes.id, current.id), isNull(crmQuotes.selectionLockedAt)))
      .returning({ id: crmQuotes.id });
    if (saved.length) return { ok: true, option: requested || current.selectedOption || null, held: false };
    const [fresh] = await db.select().from(crmQuotes).where(eq(crmQuotes.id, current.id));
    if (!fresh || !isSelectionLocked(fresh)) return { ok: false, code: "signature_required" };
    current = fresh;
  }

  const heldOption = current.selectedOption || null;
  if (requested && requested !== heldOption) return { ok: false, code: "selection_locked", heldOption };
  return { ok: true, option: heldOption, held: true };
}

/**
 * Open (or resume) the deposit checkout for a quote, from the customer's page
 * or a staff screen. Once the checkout is open the customer's choice is held:
 * it changes only if the office resets it.
 */
async function openQuoteCheckout(
  req: Request,
  res: Response,
  quote: typeof crmQuotes.$inferSelect,
  how: Pick<Parameters<typeof issueCheckout>[0], "via" | "returnUrl" | "createdById">,
) {
  const prep = await prepareQuoteCheckout(req, quote);
  if (!prep.ok) {
    const status = await getPayStatus("quote_deposit", quote.id, { selectedOption: str(req.body?.selectedOption) });
    if (prep.code === "selection_locked") {
      return res.status(409).json({ code: "selection_locked", error: selectionLockedMessage(prep.heldOption || null), status });
    }
    if (prep.code === "option_required") {
      return res.status(400).json({ code: "unavailable", error: "Please choose one of the options before continuing to payment.", status });
    }
    return res.status(400).json({
      code: "signature_required",
      error: "Signature and name are required before proceeding to payment",
      requiresSignature: true,
      status,
    });
  }
  const reply = await issueCheckout({
    kind: "quote_deposit",
    targetId: quote.id,
    method: methodOf(req),
    selectedOption: prep.option,
    ...how,
  });
  if (reply.url && !prep.held && !["accepted", "converted"].includes(quote.status || "")) {
    await lockQuoteSelection(quote.id, prep.option);
  }
  return sendReply(res, reply);
}

// ── Customer: invoice by view token ─────────────────────────────────────

async function invoiceByToken(token: string) {
  if (!token) return null;
  const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.viewToken, token)).limit(1);
  return invoice || null;
}

router.get("/api/public/pay/invoice/:token/status", async (req, res) => {
  try {
    const invoice = await invoiceByToken(req.params.token);
    if (!invoice) return res.status(404).json({ code: "not_found", error: "Invoice not found" });
    res.json(await getPayStatus("invoice", invoice.id));
  } catch (err) {
    fail(res, err, "invoice status");
  }
});

router.post("/api/public/pay/invoice/:token/checkout", async (req, res) => {
  try {
    const invoice = await invoiceByToken(req.params.token);
    if (!invoice) return res.status(404).json({ code: "not_found", error: "Invoice not found" });
    sendReply(
      res,
      await issueCheckout({
        kind: "invoice",
        targetId: invoice.id,
        method: methodOf(req),
        via: "public",
        returnUrl: `${publicBaseUrl(req)}/i/${req.params.token}`,
      }),
    );
  } catch (err) {
    fail(res, err, "invoice checkout");
  }
});

router.post("/api/public/pay/invoice/:token/confirm", async (req, res) => {
  try {
    const invoice = await invoiceByToken(req.params.token);
    if (!invoice) return res.status(404).json({ code: "not_found", error: "Invoice not found" });
    res.json(await confirmPayment("invoice", invoice.id, { sessionId: str(req.body?.sessionId) }));
  } catch (err) {
    fail(res, err, "invoice confirm");
  }
});

// ── Customer: invoice from the portal (same exposure as the portal page) ──

async function portalInvoice(id: string) {
  const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, id)).limit(1);
  if (!invoice || invoice.status === "draft" || !invoice.portalVisible) return null;
  return invoice;
}

router.get("/api/portal/pay/invoice/:id/status", async (req, res) => {
  try {
    const invoice = await portalInvoice(req.params.id);
    if (!invoice) return res.status(404).json({ code: "not_found", error: "Invoice not found" });
    res.json(await getPayStatus("invoice", invoice.id));
  } catch (err) {
    fail(res, err, "portal invoice status");
  }
});

router.post("/api/portal/pay/invoice/:id/checkout", async (req, res) => {
  try {
    const invoice = await portalInvoice(req.params.id);
    if (!invoice) return res.status(404).json({ code: "not_found", error: "Invoice not found" });
    sendReply(
      res,
      await issueCheckout({
        kind: "invoice",
        targetId: invoice.id,
        method: methodOf(req),
        via: "portal",
        returnUrl: `${publicBaseUrl(req)}/portal/invoice/${invoice.id}`,
      }),
    );
  } catch (err) {
    fail(res, err, "portal invoice checkout");
  }
});

router.post("/api/portal/pay/invoice/:id/confirm", async (req, res) => {
  try {
    const invoice = await portalInvoice(req.params.id);
    if (!invoice) return res.status(404).json({ code: "not_found", error: "Invoice not found" });
    res.json(await confirmPayment("invoice", invoice.id, { sessionId: str(req.body?.sessionId) }));
  } catch (err) {
    fail(res, err, "portal invoice confirm");
  }
});

// ── Customer: quote deposit by view token ───────────────────────────────

async function quoteByToken(token: string) {
  if (!token) return null;
  const [quote] = await db.select().from(crmQuotes).where(eq(crmQuotes.viewToken, token)).limit(1);
  return quote || null;
}

router.get("/api/public/pay/quote/:token/status", async (req, res) => {
  try {
    const quote = await quoteByToken(req.params.token);
    if (!quote) return res.status(404).json({ code: "not_found", error: "Quote not found" });
    res.json(await getPayStatus("quote_deposit", quote.id, { selectedOption: str(req.query.option) }));
  } catch (err) {
    fail(res, err, "quote status");
  }
});

router.post("/api/public/pay/quote/:token/checkout", async (req, res) => {
  try {
    const quote = await quoteByToken(req.params.token);
    if (!quote) return res.status(404).json({ code: "not_found", error: "Quote not found" });
    await openQuoteCheckout(req, res, quote, { via: "public", returnUrl: `${publicBaseUrl(req)}/q/${req.params.token}` });
  } catch (err) {
    fail(res, err, "quote checkout");
  }
});

router.post("/api/public/pay/quote/:token/confirm", async (req, res) => {
  try {
    const quote = await quoteByToken(req.params.token);
    if (!quote) return res.status(404).json({ code: "not_found", error: "Quote not found" });
    res.json(
      await confirmPayment("quote_deposit", quote.id, {
        sessionId: str(req.body?.sessionId),
        selectedOption: str(req.body?.selectedOption),
      }),
    );
  } catch (err) {
    fail(res, err, "quote confirm");
  }
});

// ── Staff ───────────────────────────────────────────────────────────────

const STAFF_KINDS: Record<string, PaymentTargetType> = {
  invoice: "invoice",
  quote: "quote_deposit",
  esign: "esign_deposit",
};

router.get("/api/crm/pay/:kind/:id", requireCrmTechOrAbove, async (req, res) => {
  try {
    const kind = STAFF_KINDS[req.params.kind];
    if (!kind) return res.status(400).json({ code: "error", error: "Unknown payment type" });
    // Make sure there is a page to send before offering one.
    if (kind === "invoice") {
      const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, req.params.id)).limit(1);
      if (invoice && invoice.status !== "draft") await ensureInvoiceToken(invoice);
    } else if (kind === "quote_deposit") {
      const [quote] = await db.select().from(crmQuotes).where(eq(crmQuotes.id, req.params.id)).limit(1);
      if (quote) await ensureQuoteToken(quote);
    }
    res.json(await getStaffView(kind, req.params.id, publicBaseUrl(req)));
  } catch (err) {
    fail(res, err, "staff payment view");
  }
});

router.post("/api/crm/pay/:kind/:id/confirm", requireCrmTechOrAbove, async (req, res) => {
  try {
    const kind = STAFF_KINDS[req.params.kind];
    if (!kind) return res.status(400).json({ code: "error", error: "Unknown payment type" });
    await confirmPayment(kind, req.params.id, { selectedOption: str(req.body?.selectedOption), includeLegacy: true });
    res.json(await getStaffView(kind, req.params.id, publicBaseUrl(req)));
  } catch (err) {
    fail(res, err, "staff payment confirm");
  }
});

router.post("/api/crm/pay/:kind/:id/checkout", requireCrmTechOrAbove, async (req, res) => {
  try {
    const kind = STAFF_KINDS[req.params.kind];
    if (kind !== "invoice" && kind !== "quote_deposit") {
      return res.status(400).json({ code: "error", error: "Checkouts can be started for invoices and quote deposits" });
    }
    const user = await getCurrentCrmUser(req);
    const via = req.body?.via === "field" ? "field" : "crm";

    if (kind === "invoice") {
      const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, req.params.id)).limit(1);
      if (!invoice) return res.status(404).json({ code: "not_found", error: "Invoice not found" });
      const token = await ensureInvoiceToken(invoice);
      return sendReply(
        res,
        await issueCheckout({
          kind,
          targetId: invoice.id,
          method: methodOf(req),
          via,
          createdById: user?.id || null,
          returnUrl: `${publicBaseUrl(req)}/i/${token}`,
        }),
      );
    }

    const [quote] = await db.select().from(crmQuotes).where(eq(crmQuotes.id, req.params.id)).limit(1);
    if (!quote) return res.status(404).json({ code: "not_found", error: "Quote not found" });
    const token = await ensureQuoteToken(quote);
    return await openQuoteCheckout(req, res, quote, {
      via,
      createdById: user?.id || null,
      returnUrl: str(req.body?.returnUrl && isSameOrigin(req, req.body.returnUrl) ? req.body.returnUrl : null) || `${publicBaseUrl(req)}/q/${token}`,
    });
  } catch (err) {
    fail(res, err, "staff checkout");
  }
});

// ── Progress invoices: the payment schedule ─────────────────────────────
// Reading is open to anyone who can see the invoice; changing the schedule
// or asking for a stage is an office action.

router.get("/api/crm/invoices/:id/stages", requireCrmTechOrAbove, async (req, res) => {
  try {
    res.json({ progress: await getProgressByInvoiceId(req.params.id) });
  } catch (err) {
    fail(res, err, "payment schedule");
  }
});

router.post("/api/crm/invoices/:id/stages", requireCrmSalesOrAbove, async (req, res) => {
  try {
    const progress = await addStage(req.params.id, {
      name: typeof req.body?.name === "string" ? req.body.name : "",
      amount: req.body?.amount,
      percent: req.body?.percent,
    });
    res.status(201).json({ progress });
  } catch (err) {
    fail(res, err, "add payment stage");
  }
});

router.patch("/api/crm/invoices/:id/stages/:stageId", requireCrmSalesOrAbove, async (req, res) => {
  try {
    const progress = await updateStage(req.params.id, req.params.stageId, {
      name: typeof req.body?.name === "string" ? req.body.name : undefined,
      amount: req.body?.amount,
      percent: req.body?.percent,
    });
    res.json({ progress });
  } catch (err) {
    fail(res, err, "change payment stage");
  }
});

router.delete("/api/crm/invoices/:id/stages/:stageId", requireCrmSalesOrAbove, async (req, res) => {
  try {
    res.json({ progress: await deleteStage(req.params.id, req.params.stageId) });
  } catch (err) {
    fail(res, err, "remove payment stage");
  }
});

router.post("/api/crm/invoices/:id/stages/:stageId/request", requireCrmSalesOrAbove, async (req, res) => {
  try {
    const user = await getCurrentCrmUser(req);
    const [invoice] = await db.select().from(crmInvoices).where(eq(crmInvoices.id, req.params.id)).limit(1);
    if (invoice) await ensureInvoiceToken(invoice);
    res.json({ progress: await requestStage(req.params.id, req.params.stageId, user?.id || null) });
  } catch (err) {
    fail(res, err, "request payment stage");
  }
});

router.post("/api/crm/invoices/:id/stages/:stageId/unrequest", requireCrmSalesOrAbove, async (req, res) => {
  try {
    res.json({ progress: await cancelStageRequest(req.params.id, req.params.stageId) });
  } catch (err) {
    fail(res, err, "cancel payment stage request");
  }
});

// ── The invoice's project (office) ──────────────────────────────────────
router.get("/api/crm/invoices/:id/project-options", requireCrmTechOrAbove, async (req, res) => {
  try {
    res.json(await listProjectChoices(req.params.id));
  } catch (err) {
    fail(res, err, "invoice project options");
  }
});

router.post("/api/crm/invoices/:id/project", requireCrmSalesOrAbove, async (req, res) => {
  try {
    const projectId = str(req.body?.projectId);
    if (!projectId) return res.status(400).json({ code: "bad_project", error: "Choose a project." });
    const user = await getCurrentCrmUser(req);
    res.json(await moveInvoiceToProject(req.params.id, projectId, user?.id || null));
  } catch (err) {
    fail(res, err, "move invoice to project");
  }
});

// ── The customer's signed choice on a quote (office) ────────────────────
router.post("/api/crm/quotes/:id/reset-selection", requireCrmSalesOrAbove, async (req, res) => {
  try {
    const user = await getCurrentCrmUser(req);
    res.json(await resetQuoteSelection(req.params.id, { id: user?.id || null, name: user?.name || null }));
  } catch (err) {
    fail(res, err, "reset quote selection");
  }
});

/** A staff screen may ask to come back to itself after checkout, but only to
 *  a page on this site (never an arbitrary address). */
function isSameOrigin(req: Request, url: unknown): boolean {
  if (typeof url !== "string") return false;
  try {
    return new URL(url).origin === new URL(publicBaseUrl(req)).origin;
  } catch {
    return false;
  }
}

export default router;
