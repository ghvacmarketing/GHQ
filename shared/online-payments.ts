// ── Online (Stripe) payments kill switch ──
// One flag, read by BOTH the server and the client bundle.
//
// false = customers and staff cannot start a Stripe payment anywhere:
//   • the server refuses to create checkouts (quote deposits, invoices,
//     e-sign deposits)
//   • on boot the server expires any checkout a customer still has open
//     (server/stripeKillSwitch.ts)
//   • the pay buttons are replaced with a "call us" notice
// The Stripe webhook, the confirm endpoints and the background reconciler
// stay live on purpose, so a payment that was already in flight (a bank
// transfer takes days to clear) still lands on the books.
//
// To turn online payments back on: set ONLINE_PAYMENTS_SWITCH to true and
// deploy. Old reusable payment links stay dead for good: since the
// double-payment fix GHQ only hands out single-use checkouts (see
// server/payments/core.ts), and the boot sweep retires any old link it finds.
//
// 2026-12-23: turned ON for cards only (staged go-live, owner's go-ahead).
const ONLINE_PAYMENTS_SWITCH = true;

// Bank transfers (ACH) have their own switch so go-live can be staged:
// cards first, bank transfers once a few card payments have gone through.
// Only read while the main switch is on.
const ONLINE_ACH_SWITCH = false;

/** Local test sandbox ONLY (npm run dev:local with PAYMENTS_SANDBOX=1 and
 *  VITE_PAYMENTS_SANDBOX=1 in .env). It can never turn payments on in
 *  production: the server check needs NODE_ENV !== "production" (and
 *  server/payments/core.ts additionally refuses any non-test Stripe key),
 *  and import.meta.env.DEV is false in every built client bundle. */
function sandboxOverride(): boolean {
  try {
    if (
      typeof process !== "undefined" &&
      process.env &&
      process.env.NODE_ENV !== "production" &&
      process.env.PAYMENTS_SANDBOX === "1"
    ) {
      return true;
    }
  } catch {
    /* no process in the browser */
  }
  try {
    // Written out literally so Vite recognizes and fills in import.meta.env.
    if (import.meta.env?.DEV && import.meta.env?.VITE_PAYMENTS_SANDBOX === "1") return true;
  } catch {
    /* no import.meta.env on the server */
  }
  return false;
}

export const PAYMENTS_SANDBOX = sandboxOverride();
export const ONLINE_PAYMENTS_ENABLED: boolean = ONLINE_PAYMENTS_SWITCH || PAYMENTS_SANDBOX;
export const ONLINE_ACH_ENABLED: boolean = ONLINE_PAYMENTS_ENABLED && ONLINE_ACH_SWITCH;

export const OFFICE_PHONE = "(706) 826-0644";

/** Customer-facing explanation shown wherever a pay button used to be. */
export const ONLINE_PAYMENTS_OFF_MESSAGE =
  `Online payments are temporarily unavailable. Please call us at ${OFFICE_PHONE} to arrange payment.`;

/** Staff-facing explanation (CRM + Field app). */
export const ONLINE_PAYMENTS_OFF_STAFF_MESSAGE =
  "Online (Stripe) payments are temporarily turned off. Record cash/check payments manually, or have the customer call the office.";
