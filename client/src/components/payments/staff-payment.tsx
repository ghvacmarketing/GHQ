// Staff side of the double-payment guard (server/payments/core.ts).
//
// What staff screens share:
//   - useStaffPayment / StaffPaymentStatus: where an online payment stands
//     for an invoice, quote deposit or e-sign deposit, plus its history.
//   - staffTakePayment: open the single-use checkout on this device.
//   - recordInvoicePayment: record cash / a check, stopping first if an
//     online payment already landed or a bank transfer is still clearing.
//
// "Payment link" for staff always means the GHQ page for that invoice or
// quote (payPageUrl). That page decides what can be paid; a processor link
// is never handed out, so nothing reusable exists to be paid twice.

import { useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Loader2, RefreshCw } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/status-dot";
import { ToastAction } from "@/components/ui/toast";
import { toast } from "@/hooks/use-toast";
import { crmFetch } from "@/lib/crmAuth";
import { apiRequest } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { ONLINE_PAYMENTS_OFF_STAFF_MESSAGE } from "@shared/online-payments";
import {
  centsToMoney,
  netPaidCents,
  paymentMethodLabel,
  payStateChip,
  type PayAttemptView,
  type PayCheckoutReply,
  type PayStaffView,
  type PayStatus,
} from "@shared/payment-status";

export type StaffPayKind = "invoice" | "quote" | "esign";

export const staffPayKey = (kind: StaffPayKind, id: string | null | undefined) => ["/api/crm/pay", kind, id] as const;

async function readJson<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as any)?.error || (body as any)?.message || "Couldn't load the payment status");
  return body as T;
}

export async function fetchStaffPayView(kind: StaffPayKind, id: string): Promise<PayStaffView> {
  return readJson<PayStaffView>(await crmFetch(`/api/crm/pay/${kind}/${id}`));
}

/** Ask the processor right now (the server also does this on its own). */
export async function confirmStaffPayment(kind: StaffPayKind, id: string, selectedOption?: string | null): Promise<PayStaffView> {
  return readJson<PayStaffView>(
    await crmFetch(`/api/crm/pay/${kind}/${id}/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selectedOption: selectedOption || null }),
    }),
  );
}

export function useStaffPayment(kind: StaffPayKind, id: string | null | undefined, opts: { enabled?: boolean; watch?: boolean } = {}) {
  return useQuery<PayStaffView>({
    queryKey: staffPayKey(kind, id),
    queryFn: () => fetchStaffPayView(kind, id as string),
    enabled: !!id && (opts.enabled ?? true),
    staleTime: 10_000,
    // Something is in flight: keep watching so the screen changes by itself.
    refetchInterval: (query) => {
      const state = query.state.data?.status.state;
      if (opts.watch || state === "checkout_open" || state === "confirming") return 5000;
      return state === "processing" ? 60_000 : false;
    },
  });
}

/** Why a payment can't be started right now, in staff words. Null when it can. */
export function staffPayBlock(status: PayStatus): { title: string; description: string } | null {
  const amount = status.attempt ? centsToMoney(status.attempt.amountCents) : null;
  switch (status.state) {
    case "paid":
      return { title: "Already paid", description: "This has been paid. Nothing else is due, so no payment was started." };
    case "processing":
      return {
        title: "Bank transfer processing",
        description: `The customer already paid${amount ? ` ${amount}` : ""} by bank transfer. It clears in 3 to 5 business days. Do not collect again.`,
      };
    case "confirming":
      return { title: "A payment is being confirmed", description: "GHQ is confirming a payment with the processor. Try again in a minute." };
    case "off":
      return { title: "Online payments are off", description: ONLINE_PAYMENTS_OFF_STAFF_MESSAGE };
    case "unavailable":
      // A job billed in stages with no stage requested: nothing to collect yet.
      if (status.progress && status.progress.remainingCents > 0 && status.progress.dueNowCents <= 0) {
        return {
          title: "Nothing is due yet",
          description: "No stage has been requested on this invoice. Open the invoice in the CRM and use Request payment on the stage you want to collect.",
        };
      }
      return { title: "Can't take an online payment", description: status.message || "Nothing is due online for this." };
    default:
      return null;
  }
}

/** Staff: take a payment on this device. Opens the single-use checkout in a
 *  new tab; the screen behind it keeps watching and flips to paid by itself.
 *  Returns the reply, or null when nothing was opened. */
export async function staffTakePayment(
  kind: "invoice" | "quote",
  id: string,
  body: Record<string, unknown> = {},
): Promise<PayCheckoutReply | null> {
  try {
    const res = await crmFetch(`/api/crm/pay/${kind}/${id}/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const reply = (await res.json().catch(() => ({}))) as PayCheckoutReply;
    if (res.ok && reply.url) {
      const url = reply.url;
      const opened = window.open(url, "_blank");
      if (opened) {
        toast({ title: "Secure checkout opened", description: "It can only be paid once. This screen updates when the payment lands." });
      } else {
        // The browser blocked the new tab: offer it as a direct tap.
        toast({
          title: "Checkout is ready",
          description: "Tap Open to take the payment. It can only be paid once.",
          duration: 60_000,
          action: (
            <ToastAction altText="Open checkout" onClick={() => window.open(url, "_blank")}>
              Open
            </ToastAction>
          ),
        });
      }
      return reply;
    }
    const block = reply.status ? staffPayBlock(reply.status) : null;
    if (block && (reply.code === "already_paid" || reply.code === "processing" || reply.code === "off" || reply.code === "unavailable")) {
      toast({ title: block.title, description: block.description });
    } else if (reply.code === "busy" || reply.code === "cannot_confirm") {
      toast({ title: "One moment", description: reply.error || "GHQ is checking on an earlier checkout. Try again in a minute." });
    } else {
      toast({
        variant: "destructive",
        title: "Couldn't open checkout",
        description: reply.error || (reply as any).message || "Nothing was charged. Please try again.",
      });
    }
    return null;
  } catch {
    toast({ variant: "destructive", title: "Couldn't open checkout", description: "Check your connection and try again. Nothing was charged." });
    return null;
  }
}

// ── In-app confirmation (no browser dialogs: the iOS shell can drop them) ──

function ConfirmHost({
  title,
  description,
  confirmLabel,
  cancelLabel,
  onDone,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  onDone: (ok: boolean) => void;
}) {
  const [open, setOpen] = useState(true);
  const finish = (ok: boolean) => {
    setOpen(false);
    onDone(ok);
  };
  return (
    <AlertDialog open={open} onOpenChange={(o) => { if (!o) finish(false); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => finish(false)}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction className="bg-red-600 text-white hover:bg-red-700" onClick={() => finish(true)}>
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function confirmInApp(opts: { title: string; description: string; confirmLabel: string; cancelLabel: string }): Promise<boolean> {
  return new Promise((resolve) => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
      // Let the close animation finish before unmounting.
      window.setTimeout(() => {
        root.unmount();
        el.remove();
      }, 300);
    };
    root.render(<ConfirmHost {...opts} onDone={done} />);
  });
}

/** Thrown when the person chose "Don't record". Not a failure: callers
 *  skip their error toast (one was already shown here). */
export function isRecordDeclined(err: unknown): boolean {
  return !!(err as any)?.recordDeclined;
}

/** Staff: record cash, a check or another offline payment on an invoice.
 *  The server first closes any checkout the customer still has open, and
 *  refuses if an online payment already landed. If a bank transfer is still
 *  clearing, the person is asked before a second payment is recorded. */
export async function recordInvoicePayment(invoiceId: string, body: Record<string, unknown>): Promise<Response> {
  const url = `/api/crm/invoices/${invoiceId}/pay`;
  try {
    return await apiRequest("POST", url, body);
  } catch (err: any) {
    if (err?.code !== "bank_transfer_processing") throw err;
    const ok = await confirmInApp({
      title: "A bank transfer is already processing",
      description: `The customer already paid ${err.amount || "this invoice"} by bank transfer, and it is still clearing (3 to 5 business days). If you record this payment too, they will have paid twice. GHQ will refund the bank transfer automatically when it clears.`,
      confirmLabel: "Record anyway",
      cancelLabel: "Don't record",
    });
    if (!ok) {
      toast({
        title: "Nothing was recorded",
        description: "The bank transfer is still processing, so nothing else is due.",
      });
      throw Object.assign(new Error("Nothing was recorded."), { recordDeclined: true });
    }
    return apiRequest("POST", url, { ...body, confirmBankTransferInFlight: true });
  }
}

// ── Status chip + history ───────────────────────────────────────────────

const CHIP_PILL = {
  neutral: "bg-slate-100 text-slate-700 border-slate-200",
  info: "bg-sky-100 text-sky-700 border-sky-200",
  success: "bg-green-100 text-green-700 border-green-200",
  warning: "bg-amber-100 text-amber-700 border-amber-200",
  danger: "bg-red-100 text-red-700 border-red-200",
} as const;

function shortWhen(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function attemptLine(a: PayAttemptView): { text: string; pill: string } {
  if (a.duplicate) {
    // Part of it was owed and kept: an overpayment, not a second payment.
    const kind = a.appliedCents > 0 ? "Overpaid" : "Duplicate";
    if (a.refundedCents > 0) return { text: `${kind}, refunded ${centsToMoney(a.refundedCents)}`, pill: CHIP_PILL.warning };
    if (a.refundDueCents > 0) return { text: `${kind}, refund in progress`, pill: CHIP_PILL.warning };
    return { text: `${kind}, needs office review`, pill: CHIP_PILL.danger };
  }
  switch (a.status) {
    case "succeeded":
      return a.refundedCents > 0
        ? { text: `Paid, ${centsToMoney(a.refundedCents)} refunded`, pill: CHIP_PILL.warning }
        : { text: "Paid", pill: CHIP_PILL.success };
    case "processing":
      return { text: "Bank transfer processing", pill: CHIP_PILL.warning };
    case "open":
    case "creating":
      return { text: "Checkout open, not paid", pill: CHIP_PILL.info };
    case "failed":
      return { text: a.failureReason ? `Failed: ${a.failureReason}` : "Failed, nothing collected", pill: CHIP_PILL.danger };
    case "expired":
      return { text: "Checkout expired, nothing collected", pill: CHIP_PILL.neutral };
    default:
      return { text: "Checkout closed, nothing collected", pill: CHIP_PILL.neutral };
  }
}

/** A job billed in stages: the most recent online payment that counted. */
function lastStagePaymentSentence(status: PayStatus): string | null {
  const p = status.progress ? status.lastPayment : null;
  if (!p) return null;
  return `Last online payment: ${centsToMoney(netPaidCents(p))}${p.paidAt ? " " + shortWhen(p.paidAt) : ""} (${paymentMethodLabel(p)}, ${p.confirmation}).`;
}

function statusSentence(status: PayStatus): string | null {
  const a = status.attempt;
  switch (status.state) {
    case "checkout_open":
      return `The customer has a ${a ? centsToMoney(a.amountCents) + " " : ""}checkout open and has not paid yet.`;
    case "confirming":
      return "A payment is being confirmed with the processor.";
    case "processing":
      return `${a ? centsToMoney(a.amountCents) + " " : ""}bank transfer submitted${a?.createdAt ? " " + shortWhen(a.createdAt) : ""}. It clears in 3 to 5 business days. Do not collect again.`;
    case "paid":
      return status.paidVia === "online" && a
        ? `${centsToMoney(netPaidCents(a))} paid online${a.paidAt ? " " + shortWhen(a.paidAt) : ""} (${paymentMethodLabel(a)}, ${a.confirmation}).${
            netPaidCents(a) < a.amountCents ? ` The customer was charged ${centsToMoney(a.amountCents)}; the extra ${centsToMoney(a.amountCents - netPaidCents(a))} went back to them.` : ""
          }`
        : null;
    case "payable":
      if (status.lastFailure) return "The last online payment did not go through. Nothing was collected.";
      return lastStagePaymentSentence(status);
    default:
      return lastStagePaymentSentence(status);
  }
}

interface StaffPaymentStatusProps {
  kind: StaffPayKind;
  id: string | null | undefined;
  enabled?: boolean;
  /** Show the list of every online attempt (collapsed by default). */
  showHistory?: boolean;
  /** Chip only: for tight header rows. */
  compact?: boolean;
  /** Query keys to refresh when a payment lands (the invoice / quote itself). */
  refreshKeys?: ReadonlyArray<ReadonlyArray<unknown>>;
  className?: string;
  /** Rendered when there is nothing to report. */
  fallback?: ReactNode;
}

/** Where an online payment stands, for staff: a chip, one plain sentence,
 *  "Check now", and (optionally) the history. Renders nothing when there has
 *  never been an online payment to talk about. */
export function StaffPaymentStatus({ kind, id, enabled = true, showHistory, compact, refreshKeys, className, fallback = null }: StaffPaymentStatusProps) {
  const queryClient = useQueryClient();
  const { data } = useStaffPayment(kind, id, { enabled });
  const [checking, setChecking] = useState(false);
  const [open, setOpen] = useState(false);

  if (!data || !id) return <>{fallback}</>;
  const { status, history } = data;
  const chip = payStateChip(status);
  const sentence = statusSentence(status);
  const inFlight = status.state === "checkout_open" || status.state === "confirming" || status.state === "processing";
  if (!chip && !sentence && (!showHistory || history.length === 0)) return <>{fallback}</>;

  const checkNow = async () => {
    setChecking(true);
    try {
      const next = await confirmStaffPayment(kind, id);
      queryClient.setQueryData(staffPayKey(kind, id), next);
      for (const key of refreshKeys || []) void queryClient.invalidateQueries({ queryKey: key as unknown[] });
      const s = next.status;
      if (s.state === "paid") toast({ title: "Payment received", description: statusSentence(s) || "This is paid." });
      else if (s.state === "processing") toast({ title: "Bank transfer processing", description: "It has not cleared yet. Nothing else is due." });
      else if (s.state === "checkout_open") toast({ title: "Not paid yet", description: "The customer's checkout is still open." });
      else if (s.state === "confirming") toast({ title: "Still confirming", description: "GHQ will keep checking with the processor." });
      else toast({ title: "No online payment found", description: "Nothing has been collected online for this." });
    } catch (e: any) {
      toast({ variant: "destructive", title: "Couldn't check", description: e?.message || "Please try again." });
    } finally {
      setChecking(false);
    }
  };

  if (compact) {
    return chip ? (
      <StatusDot pill={CHIP_PILL[chip.tone]} className={className} data-testid="chip-online-payment">
        {chip.label}
      </StatusDot>
    ) : (
      <>{fallback}</>
    );
  }

  return (
    <div className={cn("rounded-lg border border-slate-200 bg-white p-3 text-sm", className)} data-testid="staff-payment-status">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">Online payment</span>
        {chip && (
          <StatusDot pill={CHIP_PILL[chip.tone]} data-testid="chip-online-payment">
            {chip.label}
          </StatusDot>
        )}
        {inFlight && (
          <Button variant="ghost" size="sm" className="ml-auto h-7 px-2 text-xs" onClick={checkNow} disabled={checking} data-testid="button-check-payment">
            {checking ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
            Check now
          </Button>
        )}
      </div>
      {sentence && <p className="mt-1.5 text-slate-700">{sentence}</p>}
      {showHistory && history.length > 0 && (
        <div className="mt-2 border-t border-slate-100 pt-2">
          <button
            type="button"
            className="flex w-full items-center justify-between text-xs font-medium text-slate-500 hover:text-slate-700"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            data-testid="button-payment-history"
          >
            <span>
              {history.length} online payment attempt{history.length === 1 ? "" : "s"}
            </span>
            <ChevronDown className={cn("h-4 w-4 transition-transform", open && "rotate-180")} />
          </button>
          {open && (
            <ul className="mt-2 space-y-2">
              {history.map((a) => {
                const line = attemptLine(a);
                return (
                  <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                    <span className="min-w-0">
                      <StatusDot pill={line.pill} className="text-[13px]">
                        {line.text}
                      </StatusDot>
                      <span className="block pl-3.5 text-xs text-slate-500">
                        {shortWhen(a.paidAt || a.failedAt || a.createdAt)} · {paymentMethodLabel(a)} · {a.confirmation}
                      </span>
                    </span>
                    <span className="font-medium tabular-nums text-slate-900">{centsToMoney(a.amountCents)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
