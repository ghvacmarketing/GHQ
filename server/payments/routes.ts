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
//   E-sign deposits live with the other signing routes (server/esign-routes.ts).
//
// There is no route that returns a reusable link, and none that marks
// anything paid on the caller's say-so.

import { Router, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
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
  requestStage,
  StageError,
  updateStage,
} from "./progress";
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

/** Store the customer's signature ahead of a deposit checkout. signedAt is
 *  set only when the deposit actually lands, so an abandoned checkout never
 *  reads as a signed quote. Returns false when no signature is on file. */
async function saveQuoteSignature(req: Request, quote: typeof crmQuotes.$inferSelect): Promise<boolean> {
  const signatureImage = str(req.body?.signatureImage);
  const signerName = str(req.body?.signerName);
  const selectedOption = str(req.body?.selectedOption);
  if (signatureImage && signerName) {
    const signerIp = req.ip || req.headers["x-forwarded-for"]?.toString().split(",")[0] || "unknown";
    await db
      .update(crmQuotes)
      .set({ signatureImage, signerName, signerIp, updatedAt: new Date(), ...(selectedOption ? { selectedOption } : {}) })
      .where(eq(crmQuotes.id, quote.id));
    return true;
  }
  // Coming back to a checkout that is already open: the signature from the
  // first try is on file.
  return !!quote.signatureImage && !!quote.signerName;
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
    if (!(await saveQuoteSignature(req, quote))) {
      return res.status(400).json({
        code: "signature_required",
        error: "Signature and name are required before proceeding to payment",
        requiresSignature: true,
        status: await getPayStatus("quote_deposit", quote.id, { selectedOption: str(req.body?.selectedOption) }),
      });
    }
    sendReply(
      res,
      await issueCheckout({
        kind: "quote_deposit",
        targetId: quote.id,
        method: methodOf(req),
        via: "public",
        returnUrl: `${publicBaseUrl(req)}/q/${req.params.token}`,
        selectedOption: str(req.body?.selectedOption),
      }),
    );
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
    if (!(await saveQuoteSignature(req, quote))) {
      return res.status(400).json({
        code: "signature_required",
        error: "Signature and name are required before proceeding to payment",
        requiresSignature: true,
      });
    }
    const token = await ensureQuoteToken(quote);
    return sendReply(
      res,
      await issueCheckout({
        kind,
        targetId: quote.id,
        method: methodOf(req),
        via,
        createdById: user?.id || null,
        returnUrl: str(req.body?.returnUrl && isSameOrigin(req, req.body.returnUrl) ? req.body.returnUrl : null) || `${publicBaseUrl(req)}/q/${token}`,
        selectedOption: str(req.body?.selectedOption),
      }),
    );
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
