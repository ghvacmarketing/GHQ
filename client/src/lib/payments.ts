// Client side of the double-payment guard (server/payments/core.ts).
//
// A pay page never decides for itself whether paying is safe. It asks the
// server for a PayStatus and renders that: Pay buttons exist only while the
// server says "payable" (or "checkout_open", where the button resumes the
// same single-use checkout). This hook keeps that status fresh, opens the
// checkout, handles the trip back from it, and announces every change with a
// toast. The lasting record on the page is <PaymentStatusPanel />.

import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import type { PaymentMethod } from "@shared/payment-fees";
import { centsToMoney, netPaidCents, type PayCheckoutReply, type PayState, type PayStatus } from "@shared/payment-status";

export interface PayEndpoints {
  status: string;
  checkout: string;
  confirm: string;
}

export const payEndpoints = {
  invoice: (token: string): PayEndpoints => ({
    status: `/api/public/pay/invoice/${token}/status`,
    checkout: `/api/public/pay/invoice/${token}/checkout`,
    confirm: `/api/public/pay/invoice/${token}/confirm`,
  }),
  portalInvoice: (id: string): PayEndpoints => ({
    status: `/api/portal/pay/invoice/${id}/status`,
    checkout: `/api/portal/pay/invoice/${id}/checkout`,
    confirm: `/api/portal/pay/invoice/${id}/confirm`,
  }),
  quote: (token: string): PayEndpoints => ({
    status: `/api/public/pay/quote/${token}/status`,
    checkout: `/api/public/pay/quote/${token}/checkout`,
    confirm: `/api/public/pay/quote/${token}/confirm`,
  }),
  esign: (token: string): PayEndpoints => ({
    status: `/api/sign/${token}/pay/status`,
    checkout: `/api/sign/${token}/pay/checkout`,
    confirm: `/api/sign/${token}/pay/confirm`,
  }),
};

export interface UsePaymentOptions {
  /** Quote option the deposit is for (changes the amounts). */
  selectedOption?: string | null;
  /** Called once each time the status becomes paid or processing. */
  onSettled?: (status: PayStatus) => void;
  enabled?: boolean;
}

export interface PaymentController {
  status: PayStatus | null;
  state: PayState | null;
  /** First load of the status. */
  loading: boolean;
  /** The secure checkout is being opened; the Pay buttons are locked. */
  opening: boolean;
  /** Just back from checkout and still confirming with the processor. */
  returning: boolean;
  /** True only when the server says a checkout may be started or resumed. */
  canPay: boolean;
  startCheckout: (method: PaymentMethod, extra?: Record<string, unknown>) => Promise<PayCheckoutReply | null>;
  /** Re-check with the processor now. */
  refresh: () => Promise<void>;
}

const RETURN_FLAGS = ["return", "success"]; // "success" = links issued before the fix

/** Reads and strips the ?payment= / ?session_id= / ?paid= markers a checkout
 *  leaves on the way back, so a refresh never replays them. */
function takeReturnMarkers(): { returned: boolean; canceled: boolean; sessionId: string | null } {
  if (typeof window === "undefined") return { returned: false, canceled: false, sessionId: null };
  const url = new URL(window.location.href);
  const payment = url.searchParams.get("payment");
  const paid = url.searchParams.get("paid");
  const sessionId = url.searchParams.get("session_id");
  const returned = (!!payment && RETURN_FLAGS.includes(payment)) || paid === "1";
  const canceled = payment === "canceled";
  if (payment || paid || sessionId) {
    url.searchParams.delete("payment");
    url.searchParams.delete("paid");
    url.searchParams.delete("session_id");
    window.history.replaceState({}, "", url.pathname + (url.search ? url.search : "") + url.hash);
  }
  return { returned, canceled, sessionId };
}

export function usePayment(endpoints: PayEndpoints | null, options: UsePaymentOptions = {}): PaymentController {
  const { toast } = useToast();
  const { selectedOption = null, onSettled, enabled = true } = options;
  const [status, setStatus] = useState<PayStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState(false);
  const [returning, setReturning] = useState(false);

  const openingRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  const prevStateRef = useRef<PayState | null>(null);
  const announceRef = useRef(false); // announce the first status too (we just came back from checkout)
  const lastPaymentRef = useRef<string | null>(null); // progress invoices: the stage payment already announced
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  const optionRef = useRef(selectedOption);
  optionRef.current = selectedOption;

  const statusUrl = endpoints?.status || null;
  const confirmUrl = endpoints?.confirm || null;
  const checkoutUrl = endpoints?.checkout || null;

  // Every status the page shows passes through here: one place for toasts.
  const accept = useCallback(
    (next: PayStatus) => {
      const prev = prevStateRef.current;
      const first = prev === null;
      const announce = !first || announceRef.current;
      // Progress invoice: a stage was paid and the invoice still has later
      // stages, so the state is not "paid". Say clearly that it went through.
      const lastPaymentId = next.progress ? next.lastPayment?.id || null : null;
      const settledForNow = next.state === "unavailable" || next.state === "payable" || next.state === "off";
      if (lastPaymentId && settledForNow && lastPaymentId !== lastPaymentRef.current && (first ? announceRef.current : true)) {
        const p = next.lastPayment!;
        const more = next.progress!.dueNowCents > 0;
        toast({
          title: "Payment received",
          description: `Thank you! ${centsToMoney(netPaidCents(p))} paid. ${more ? "Another payment is due below." : "Nothing else is due right now."}`,
          duration: 12000,
        });
        onSettledRef.current?.(next);
        announceRef.current = false;
      }
      if (settledForNow || next.state === "paid") lastPaymentRef.current = lastPaymentId;
      if (next.state !== prev) {
        if (announce && next.state === "paid" && next.refund && next.paidVia !== "online") {
          // Came back from paying something that was already paid another way.
          toast({
            title: "This was already paid",
            description: `Your online payment of ${centsToMoney(next.refund.amountCents)} is being refunded. You do not need to do anything.`,
            duration: 15000,
          });
          onSettledRef.current?.(next);
        } else if (announce && next.state === "paid" && next.refund && next.refund.appliedCents > 0) {
          // Paid more than was still owed: say what was kept and what goes back.
          const back = next.refund.refundedCents || next.refund.refundDueCents;
          toast({
            title: "Payment received",
            description: `${centsToMoney(netPaidCents(next.refund))} paid. The extra ${centsToMoney(back)} is being refunded to you.`,
            duration: 15000,
          });
          onSettledRef.current?.(next);
        } else if (announce && next.state === "paid") {
          toast({
            title: "Payment received",
            description: `Thank you! ${next.attempt ? centsToMoney(next.attempt.amountCents) + " paid. " : ""}You're all set.`,
            duration: 10000,
          });
          onSettledRef.current?.(next);
        } else if (announce && next.state === "processing") {
          toast({
            title: "Bank transfer received",
            description: "It clears in 3 to 5 business days. You do not need to pay again.",
            duration: 10000,
          });
          onSettledRef.current?.(next);
        } else if (!first && next.state === "payable" && next.lastFailure && (prev === "processing" || prev === "confirming" || prev === "checkout_open")) {
          toast({
            variant: "destructive",
            title: "Payment did not go through",
            description: "No money was collected. You can try again.",
            duration: 10000,
          });
        }
        if (next.state !== "confirming" && next.state !== "checkout_open") announceRef.current = false;
      }
      prevStateRef.current = next.state;
      setStatus(next);
    },
    [toast],
  );

  const fetchStatus = useCallback(async () => {
    if (!statusUrl) return;
    const url = optionRef.current ? `${statusUrl}?option=${encodeURIComponent(optionRef.current)}` : statusUrl;
    const res = await fetch(url, { credentials: "include" });
    if (res.ok) accept(await res.json());
  }, [statusUrl, accept]);

  const confirm = useCallback(async () => {
    if (!confirmUrl) return;
    const res = await fetch(confirmUrl, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: sessionIdRef.current, selectedOption: optionRef.current }),
    });
    if (res.ok) accept(await res.json());
  }, [confirmUrl, accept]);

  // First load, including the trip back from checkout.
  useEffect(() => {
    if (!statusUrl || !enabled) return;
    let cancelled = false;
    const markers = takeReturnMarkers();
    sessionIdRef.current = markers.sessionId;
    (async () => {
      try {
        if (markers.returned) {
          announceRef.current = true;
          setReturning(true);
          await confirm();
        } else if (markers.canceled) {
          toast({ title: "Checkout closed", description: "You have not been charged." });
          await confirm();
        } else {
          await fetchStatus();
          // Something may have finished in another tab or on another device.
          const s = prevStateRef.current;
          if (s === "checkout_open" || s === "confirming" || s === "processing") await confirm();
        }
      } catch {
        /* the polling below keeps trying */
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusUrl, enabled]);

  // The amounts depend on the chosen quote option.
  useEffect(() => {
    if (!statusUrl || !enabled || loading) return;
    void fetchStatus().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOption]);

  // Keep it fresh. How often depends on what we are waiting for.
  const state = status?.state ?? null;
  useEffect(() => {
    if (!statusUrl || !enabled || loading) return;
    let ticks = 0;
    const waiting = state === "confirming" || (returning && state === "checkout_open");
    const everyMs = waiting ? 2500 : state === "checkout_open" ? 8000 : state === "processing" ? 60000 : 45000;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      ticks++;
      if (returning && ticks > 16) setReturning(false); // ~40s: stop calling it "just back"
      const call = waiting || state === "checkout_open" ? confirm : fetchStatus;
      void call().catch(() => {});
    }, everyMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") void (state === "checkout_open" || waiting ? confirm() : fetchStatus()).catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [statusUrl, enabled, loading, state, returning, confirm, fetchStatus]);

  useEffect(() => {
    if (returning && state && state !== "confirming" && state !== "checkout_open") setReturning(false);
  }, [returning, state]);

  // Back button out of the checkout (page restored from the browser's cache):
  // unlock the buttons and ask the server where things stand.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      openingRef.current = false;
      setOpening(false);
      void confirm().catch(() => {});
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [confirm]);

  const startCheckout = useCallback(
    async (method: PaymentMethod, extra: Record<string, unknown> = {}): Promise<PayCheckoutReply | null> => {
      if (!checkoutUrl || openingRef.current) return null;
      openingRef.current = true;
      setOpening(true);
      let leaving = false;
      try {
        const res = await fetch(checkoutUrl, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paymentMethod: method, selectedOption: optionRef.current, ...extra }),
        });
        const reply = (await res.json().catch(() => ({}))) as PayCheckoutReply;
        if (reply.status) accept(reply.status);
        if (res.ok && reply.url) {
          // Same tab on purpose: one flow, and the way back lands on this page.
          leaving = true;
          window.location.assign(reply.url);
          return reply;
        }
        switch (reply.code) {
          case "already_paid":
            toast({ title: "Already paid", description: "This has already been paid. You do not need to pay again." });
            break;
          case "processing":
            toast({ title: "Bank transfer already processing", description: "You do not need to pay again. We'll email you when it clears." });
            break;
          case "busy":
          case "cannot_confirm":
            toast({ title: "One moment", description: reply.error || "We're checking on an earlier checkout. Please try again in a minute." });
            break;
          case "selection_locked":
            // Signed for one option already (another tab, or an old copy of the page).
            toast({ title: "Your choice is already signed", description: reply.error || "To change your choice, please call us.", duration: 12000 });
            break;
          case "signature_required":
          case "off":
          case "unavailable":
          case "method_unavailable":
            toast({ title: "Can't start payment", description: reply.error || "Online payment isn't available for this right now." });
            break;
          default:
            toast({
              variant: "destructive",
              title: "Couldn't open checkout",
              description: reply.error || "You have not been charged. Please try again.",
            });
        }
        return reply;
      } catch {
        toast({
          variant: "destructive",
          title: "Couldn't open checkout",
          description: "Check your connection and try again. You have not been charged.",
        });
        return null;
      } finally {
        if (!leaving) {
          openingRef.current = false;
          setOpening(false);
        }
      }
    },
    [checkoutUrl, accept, toast],
  );

  return {
    status,
    state,
    loading: loading && !status,
    opening,
    returning,
    canPay: !opening && !returning && (state === "payable" || state === "checkout_open"),
    startCheckout,
    refresh: confirm,
  };
}
