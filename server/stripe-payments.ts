import { Router, type RequestHandler } from "express";
import { storage } from "./storage";
import { ONLINE_PAYMENTS_ENABLED, ONLINE_PAYMENTS_OFF_MESSAGE } from "@shared/online-payments";
import { requireCrmAdmin, requireCrmTechOrAbove } from "./crm-auth";
import { getDepositPercentage } from "./payments/core";

// What is left of the original Stripe routes. Starting, confirming and
// recording payments now lives in server/payments/ (routes.ts + core.ts):
// single-use checkouts, one live checkout per invoice / deposit, and one
// recorder. The old endpoints that handed out REUSABLE payment links and
// marked things paid from the browser are gone on purpose; they are what let
// customers pay twice.

const router = Router();

// Kill switch (shared/online-payments.ts).
const requireOnlinePayments: RequestHandler = (_req, res, next) => {
  if (ONLINE_PAYMENTS_ENABLED) return next();
  res.status(503).json({ error: ONLINE_PAYMENTS_OFF_MESSAGE, onlinePaymentsDisabled: true });
};

// Retired endpoints. An old browser tab or cached app bundle that still calls
// one gets a clear answer instead of a reusable link.
const retired: RequestHandler = (_req, res) => {
  res.status(410).json({
    error: "This page is out of date. Please refresh and try again.",
    code: "refresh_required",
  });
};
router.post("/api/stripe/quote/:quoteId/payment-link", retired);
router.post("/api/stripe/invoice/:invoiceId/payment-link", retired);
router.post("/api/stripe/invoice/:invoiceId/verify-payment", retired);
router.post("/api/stripe/quote/:quoteId/verify-deposit", retired);

// Deposit percentage: anyone may read it (the public quote page shows it);
// only an admin may change it.
router.get("/api/stripe/settings/deposit-percentage", async (_req, res) => {
  const percentage = await getDepositPercentage();
  res.json({ depositPercentage: percentage });
});

router.post("/api/stripe/settings/deposit-percentage", requireCrmAdmin, async (req, res) => {
  try {
    const { percentage } = req.body;
    if (typeof percentage !== 'number' || percentage < 1 || percentage > 100) {
      return res.status(400).json({ error: "Percentage must be between 1 and 100" });
    }

    await storage.setSetting('stripe_deposit_percentage', percentage.toString());
    res.json({ depositPercentage: percentage });
  } catch (error: any) {
    console.error("Error setting deposit percentage:", error);
    res.status(500).json({ error: error.message || "Failed to save setting" });
  }
});

// Get Stripe publishable key for frontend
router.get("/api/stripe/config", async (_req, res) => {
  try {
    const { getStripePublishableKey } = await import("./stripeClient");
    const publishableKey = await getStripePublishableKey();
    res.json({ publishableKey });
  } catch (error: any) {
    console.error("Error getting Stripe config:", error);
    res.status(500).json({ error: error.message || "Failed to get Stripe config" });
  }
});

// Text a customer the link to their GHQ pay page. Staff only: this relays an
// arbitrary message through the company's number.
router.post("/api/stripe/send-payment-link-sms", requireCrmTechOrAbove, requireOnlinePayments, async (req, res) => {
  try {
    const { to, message } = req.body;
    
    if (!to || !message) {
      return res.status(400).json({ error: "Phone number and message are required" });
    }

    // Format phone number if needed
    let phoneNumber = to.replace(/\D/g, '');
    if (!phoneNumber.startsWith('1') && phoneNumber.length === 10) {
      phoneNumber = '1' + phoneNumber;
    }
    if (!phoneNumber.startsWith('+')) {
      phoneNumber = '+' + phoneNumber;
    }

    // Check if Twilio is configured
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    const fromNumber = process.env.TWILIO_PHONE_NUMBER;

    if (!accountSid || !authToken || !fromNumber) {
      return res.status(503).json({ 
        error: "SMS service not configured. Please set up Twilio credentials." 
      });
    }

    // Send SMS via Twilio API
    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Authorization': 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
        },
        body: new URLSearchParams({
          To: phoneNumber,
          From: fromNumber,
          Body: message,
        }),
      }
    );

    if (!response.ok) {
      const errorData = await response.json();
      console.error('Twilio API error:', errorData);
      return res.status(500).json({ error: "Failed to send SMS" });
    }

    const data = await response.json();
    console.log('Payment link SMS sent:', data.sid);
    res.json({ success: true, messageSid: data.sid });
  } catch (error: any) {
    console.error("Error sending payment link SMS:", error);
    res.status(500).json({ error: error.message || "Failed to send SMS" });
  }
});

export default router;
