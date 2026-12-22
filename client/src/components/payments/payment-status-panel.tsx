// The one place a customer reads where their payment stands. Used on the
// invoice, quote, e-sign and portal pages so every page says the same thing
// in the same words. It renders exactly what the server reports (see
// client/src/lib/payments.ts): Pay buttons appear only while a checkout may
// be started or resumed, and never once something is paid or in flight.
//
// Toasts announce each change; this panel is what stays on the page.

import type { ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Clock, CreditCard, Landmark, Loader2, Lock, Phone, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PaymentMethod } from "@shared/payment-fees";
import { surchargeLabel } from "@shared/payment-fees";
import { centsToMoney, failureForCustomer, netPaidCents, paymentMethodLabel, type PayAttemptView, type PayStatus } from "@shared/payment-status";
import type { PaymentController } from "@/lib/payments";

const BRAND_COLOR = "#711419";

function when(iso: string | null | undefined): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-US", { month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

function Shell({
  tone,
  icon,
  title,
  children,
  testId,
}: {
  tone: "success" | "warning" | "info" | "danger" | "neutral";
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  testId: string;
}) {
  const tones = {
    success: "border-green-200 bg-green-50",
    warning: "border-amber-200 bg-amber-50",
    info: "border-sky-200 bg-sky-50",
    danger: "border-red-200 bg-red-50",
    neutral: "border-slate-200 bg-slate-50",
  } as const;
  const titles = {
    success: "text-green-900",
    warning: "text-amber-900",
    info: "text-sky-900",
    danger: "text-red-900",
    neutral: "text-slate-900",
  } as const;
  return (
    <div
      className={cn("rounded-xl border p-4 sm:p-5", tones[tone])}
      role="status"
      aria-live="polite"
      data-testid={testId}
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 shrink-0">{icon}</div>
        <div className="min-w-0 flex-1">
          <p className={cn("text-base font-semibold leading-snug", titles[tone])}>{title}</p>
          {children}
        </div>
      </div>
    </div>
  );
}

function Details({ rows }: { rows: Array<[string, string | null | undefined]> }) {
  const shown = rows.filter(([, v]) => !!v);
  if (shown.length === 0) return null;
  return (
    <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 border-t border-black/5 pt-3 text-sm">
      {shown.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-slate-500">{k}</dt>
          <dd className="font-medium text-slate-900 tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function receiptRows(a: PayAttemptView, dateLabel: string, date: string | null): Array<[string, string | null]> {
  return [
    // Net of any refund, so the receipt never shows money we sent back.
    ["Amount", centsToMoney(netPaidCents(a))],
    [dateLabel, when(date)],
    ["Paid with", paymentMethodLabel(a)],
    ["Confirmation", a.confirmation],
  ];
}

/** The customer paid online when it was not needed. Shown with every state,
 *  so "Paid" is never the only thing they read after being charged. */
function RefundNotice({ status }: { status: PayStatus }) {
  const r = status.refund;
  if (!r) return null;
  const amount = centsToMoney(r.refundedCents || r.refundDueCents || r.amountCents);
  const how = paymentMethodLabel(r);
  // Part of the payment was owed and kept; only the extra goes back.
  const partial = r.appliedCents > 0;
  const kept = centsToMoney(netPaidCents(r));
  let title: string;
  let body: string;
  if (r.refundedCents > 0) {
    title = partial ? "We refunded the extra you paid" : "Your online payment was refunded";
    body = partial
      ? `Part of this was already paid when your online payment of ${centsToMoney(r.amountCents)} arrived. We kept ${kept} and refunded ${amount} to your ${how}. Refunds take 5 to 10 business days to show on a statement.`
      : `This was already paid when your online payment arrived, so we refunded ${amount} to your ${how}. Refunds take 5 to 10 business days to show on a statement.`;
  } else if (r.refundDueCents > 0) {
    title = partial ? "The extra you paid is being refunded" : "Your online payment is being refunded";
    body = partial
      ? `Part of this was already paid when your online payment of ${centsToMoney(r.amountCents)} arrived. We are keeping ${kept} and refunding ${amount} to your ${how}. You do not need to do anything.`
      : `This was already paid when your online payment arrived. We are refunding ${amount} to your ${how}. You do not need to do anything.`;
  } else {
    title = "We are reviewing your online payment";
    body = `This was already paid when your online payment of ${centsToMoney(r.amountCents)} arrived. Our office is reviewing it and will contact you. Questions? Call ${status.officePhone}.`;
  }
  return (
    <Shell tone="info" icon={<Undo2 className="h-6 w-6 text-sky-600" />} title={title} testId="pay-panel-refund">
      <p className="mt-1 text-sm text-sky-800">{body}</p>
      <Details rows={[["Reference", r.confirmation]]} />
    </Shell>
  );
}

export interface PayButtonsContext {
  status: PayStatus;
  opening: boolean;
  disabled: boolean;
  start: (method: PaymentMethod) => void;
}

interface Props {
  pay: PaymentController;
  /** Pages with their own step before paying (a signature) pass their own
   *  buttons; they are shown only where the default ones would be. */
  renderPayButtons?: (ctx: PayButtonsContext) => ReactNode;
  /** Extra condition from the page (e.g. "sign first"); disables the buttons. */
  payDisabled?: boolean;
  /** Called instead of starting checkout directly (the page adds its own data). */
  onPay?: (method: PaymentMethod) => void;
  /** Render nothing when there is simply nothing to pay here. */
  hideWhenUnavailable?: boolean;
  className?: string;
}

function DefaultPayButtons({ status, opening, disabled, start }: PayButtonsContext) {
  const ach = status.options.find((o) => o.method === "ach");
  const card = status.options.find((o) => o.method === "card");
  const single = status.options.length === 1 && card && card.surchargeCents === 0;
  const lockedLabel = (
    <>
      <Loader2 className="mr-2 h-5 w-5 animate-spin" />
      Opening secure checkout…
    </>
  );
  return (
    <div className="space-y-3">
      {ach && (
        <Button
          type="button"
          onClick={() => start("ach")}
          disabled={disabled}
          className="h-auto w-full whitespace-normal py-4 text-base text-white sm:text-lg"
          style={{ backgroundColor: BRAND_COLOR }}
          data-testid="button-pay-ach"
        >
          {opening ? lockedLabel : (
            <>
              <Landmark className="mr-2 h-5 w-5 shrink-0" />
              Pay by Bank Transfer · {centsToMoney(ach.amountCents)}
            </>
          )}
        </Button>
      )}
      {card && (
        <Button
          type="button"
          onClick={() => start("card")}
          disabled={disabled}
          variant={ach ? "outline" : "default"}
          className={cn("h-auto w-full whitespace-normal py-4 text-base sm:text-lg", !ach && "text-white")}
          style={ach ? { borderColor: BRAND_COLOR, color: BRAND_COLOR } : { backgroundColor: BRAND_COLOR }}
          data-testid="button-pay-card"
        >
          {opening && !ach ? lockedLabel : (
            <>
              <CreditCard className="mr-2 h-5 w-5 shrink-0" />
              {single ? "Pay Deposit" : "Pay by Card"} · {centsToMoney(card.amountCents)}
            </>
          )}
        </Button>
      )}
      {card && card.surchargeCents > 0 && (
        <p className="text-center text-xs text-slate-500">
          {ach ? "Bank transfer has no fee. " : ""}Card payments include a {surchargeLabel("card")} convenience fee (
          {centsToMoney(card.surchargeCents)}).
        </p>
      )}
      <p className="flex items-center justify-center gap-1.5 text-center text-xs text-slate-500">
        <Lock className="h-3 w-3" /> Secure checkout by Stripe. You can only be charged once.
      </p>
    </div>
  );
}

export function PaymentStatusPanel(props: Props) {
  const status = props.pay.status;
  const body = <PaymentStatusBody {...props} className={status?.refund ? undefined : props.className} />;
  if (!status?.refund || props.pay.loading) return body;
  return (
    <div className={cn("space-y-4", props.className)}>
      <RefundNotice status={status} />
      {body}
    </div>
  );
}

function PaymentStatusBody({ pay, renderPayButtons, payDisabled, onPay, hideWhenUnavailable, className }: Props) {
  const { status, opening, returning, loading } = pay;

  if (loading || !status) {
    return (
      <div className={cn("rounded-xl border border-slate-200 bg-slate-50 p-4", className)} data-testid="pay-panel-loading">
        <div className="flex items-center gap-3 text-sm text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" /> Checking payment status…
        </div>
      </div>
    );
  }

  const start = (method: PaymentMethod) => (onPay ? onPay(method) : void pay.startCheckout(method));
  const buttons = (extraDisabled = false) => {
    const ctx: PayButtonsContext = { status, opening, disabled: opening || !!payDisabled || extraDisabled, start };
    return renderPayButtons ? renderPayButtons(ctx) : <DefaultPayButtons {...ctx} />;
  };
  const a = status.attempt;

  // Just back from checkout and not settled yet: never show Pay here.
  if (returning && (status.state === "checkout_open" || status.state === "confirming")) {
    return (
      <div className={className}>
        <Shell tone="info" icon={<Loader2 className="h-6 w-6 animate-spin text-sky-600" />} title="Confirming your payment…" testId="pay-panel-confirming">
          <p className="mt-1 text-sm text-sky-800">This page updates by itself. Please don't pay again.</p>
        </Shell>
      </div>
    );
  }

  switch (status.state) {
    case "paid":
      return (
        <div className={className}>
          <Shell tone="success" icon={<CheckCircle2 className="h-6 w-6 text-green-600" />} title="Paid. Thank you!" testId="pay-panel-paid">
            <p className="mt-1 text-sm text-green-800">You're all set. Nothing else is due for this, and you do not need to pay again.</p>
            {a ? (
              <Details rows={receiptRows(a, "Paid on", a.paidAt || status.paidAt)} />
            ) : (
              <Details rows={[["Paid on", when(status.paidAt)]]} />
            )}
          </Shell>
        </div>
      );

    case "processing":
      return (
        <div className={className}>
          <Shell tone="warning" icon={<Clock className="h-6 w-6 text-amber-600" />} title="Bank transfer received" testId="pay-panel-processing">
            <p className="mt-1 text-sm text-amber-900">
              It clears in 3 to 5 business days. <span className="font-semibold">You do not need to pay again.</span> We'll email you when it clears.
            </p>
            {a && <Details rows={receiptRows(a, "Submitted", a.createdAt)} />}
          </Shell>
        </div>
      );

    case "confirming":
      return (
        <div className={className}>
          <Shell tone="info" icon={<Loader2 className="h-6 w-6 animate-spin text-sky-600" />} title="Confirming your payment…" testId="pay-panel-confirming">
            <p className="mt-1 text-sm text-sky-800">
              This page updates by itself. Please don't pay again. If it takes more than a few minutes, call us at {status.officePhone}.
            </p>
          </Shell>
        </div>
      );

    case "checkout_open":
      return (
        <div className={cn("space-y-4", className)}>
          <Shell tone="info" icon={<Lock className="h-6 w-6 text-sky-600" />} title="Your secure checkout is open" testId="pay-panel-checkout-open">
            <p className="mt-1 text-sm text-sky-800">
              You started a payment{a ? ` of ${centsToMoney(a.amountCents)}` : ""} and haven't finished it. Nothing has been charged. Continue below; it can only be paid once.
            </p>
          </Shell>
          {buttons()}
        </div>
      );

    case "payable":
      return (
        <div className={cn("space-y-4", className)}>
          {status.lastFailure && (
            <Shell tone="danger" icon={<AlertTriangle className="h-6 w-6 text-red-600" />} title="Your last payment did not go through" testId="pay-panel-failed">
              <p className="mt-1 text-sm text-red-800">
                No money was collected.{failureForCustomer(status.lastFailure.failureReason) ? ` ${failureForCustomer(status.lastFailure.failureReason)}.` : ""} You can try again below, or call us at {status.officePhone}.
              </p>
            </Shell>
          )}
          <div data-testid="pay-panel-payable">{buttons()}</div>
        </div>
      );

    case "off":
      return (
        <div className={className}>
          <Shell tone="warning" icon={<Phone className="h-6 w-6 text-amber-600" />} title="Online payments are paused" testId="notice-online-payments-off">
            <p className="mt-1 text-sm text-amber-900">Please call us at {status.officePhone} to arrange payment.</p>
          </Shell>
        </div>
      );

    case "unavailable":
    default:
      if (hideWhenUnavailable) return null;
      return (
        <div className={className}>
          <Shell tone="neutral" icon={<AlertTriangle className="h-6 w-6 text-slate-500" />} title="Online payment isn't available here" testId="pay-panel-unavailable">
            <p className="mt-1 text-sm text-slate-600">{status.message || `Please call us at ${status.officePhone}.`}</p>
          </Shell>
        </div>
      );
  }
}
