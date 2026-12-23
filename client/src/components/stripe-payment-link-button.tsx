import { useState } from "react";
import { Button } from "@/components/ui/button";
import { CreditCard, Link as LinkIcon, Loader2, Copy, Check, MessageSquare } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { ONLINE_PAYMENTS_ENABLED } from "@shared/online-payments";
import { centsToMoney, payStateChip, type PayStaffView } from "@shared/payment-status";
import { fetchStaffPayView, staffPayBlock } from "@/components/payments/staff-payment";

interface PaymentLinkButtonProps {
  type: "quote" | "invoice";
  id: string;
  quoteCategory?: string | null;
  total: number;
  customerPhone?: string | null;
  disabled?: boolean;
  buttonSize?: "sm" | "default" | "lg" | "icon";
  variant?: "default" | "outline" | "ghost" | "link" | "secondary" | "destructive";
}

export function PaymentLinkButton({
  type,
  id,
  quoteCategory,
  total,
  customerPhone,
  disabled = false,
  buttonSize = "sm",
  variant = "outline",
}: PaymentLinkButtonProps) {
  const { toast } = useToast();
  const [isLoading, setIsLoading] = useState(false);
  const [showDialog, setShowDialog] = useState(false);
  // The "payment link" is the GHQ page for this invoice or quote. That page
  // decides what can be paid (once), so it is safe to send more than once;
  // a processor link is never handed out.
  const [paymentLink, setPaymentLink] = useState<string | null>(null);
  const [view, setView] = useState<PayStaffView | null>(null);
  const [copied, setCopied] = useState(false);
  const [isSendingText, setIsSendingText] = useState(false);

  const isQuote = type === "quote";
  // Allow payment links for these quote categories
  const paymentLinkCategories = ["custom install", "proposal builder", "custom service", "install"];
  const hasPaymentLinkCategory = isQuote && paymentLinkCategories.includes(quoteCategory || "");

  // Online payments switched off (shared/online-payments.ts): no link to hand out.
  if (!ONLINE_PAYMENTS_ENABLED) {
    return null;
  }

  if (isQuote && !hasPaymentLinkCategory) {
    return null;
  }

  if (total <= 0) {
    return null;
  }

  const handleGenerateLink = async () => {
    setIsLoading(true);
    try {
      const next = await fetchStaffPayView(isQuote ? "quote" : "invoice", id);
      // Paid, bank transfer clearing, being confirmed, or not payable online:
      // say so and hand out nothing.
      const block = staffPayBlock(next.status);
      if (block) {
        toast({ title: block.title, description: block.description });
        return;
      }
      if (!next.payPageUrl) {
        toast({
          title: "No page to send yet",
          description: isQuote ? "Save the quote first, then try again." : "Send or finalize the invoice first, then try again.",
          variant: "destructive",
        });
        return;
      }
      setView(next);
      setPaymentLink(next.payPageUrl);
      setShowDialog(true);
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message || "Couldn't load the payment page",
        variant: "destructive",
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleCopyLink = async () => {
    if (!paymentLink) return;
    try {
      await navigator.clipboard.writeText(paymentLink);
      setCopied(true);
      toast({ title: "Copied!", description: "Payment link copied to clipboard" });
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({
        title: "Failed to copy",
        description: "Please copy the link manually",
        variant: "destructive",
      });
    }
  };

  const handleSendViaText = async () => {
    if (!paymentLink || !customerPhone) {
      toast({
        title: "Cannot send text",
        description: "No phone number available for this customer",
        variant: "destructive",
      });
      return;
    }

    setIsSendingText(true);
    try {
      const message = `Here is your payment link: ${paymentLink}`;
      const res = await apiRequest("POST", "/api/stripe/send-payment-link-sms", {
        to: customerPhone,
        message,
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Failed to send SMS");
      }
      toast({ title: "Sent!", description: "Payment link sent via text" });
      setShowDialog(false);
    } catch (error: any) {
      toast({
        title: "Failed to send text",
        description: error.message || "Could not send SMS",
        variant: "destructive",
      });
    } finally {
      setIsSendingText(false);
    }
  };

  return (
    <>
      <Button
        variant={variant}
        size={buttonSize}
        onClick={handleGenerateLink}
        disabled={disabled || isLoading}
        data-testid="button-payment-link"
      >
        {isLoading ? (
          <Loader2 className="h-4 w-4 mr-2 animate-spin" />
        ) : (
          <CreditCard className="h-4 w-4 mr-2" />
        )}
        Payment Link
      </Button>

      <Dialog open={showDialog} onOpenChange={setShowDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Customer payment page</DialogTitle>
            <DialogDescription>
              {view?.status.progress?.dueLabel
                ? `The customer pays what is due now (${view.status.progress.dueLabel}) on this page, not the whole job.`
                : isQuote
                  ? "The customer signs and pays the deposit on this page."
                  : "The customer pays this invoice on this page."}{" "}
              It can only be paid once, so it is safe to send again.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            {view && (
              <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-sm" data-testid="payment-link-amounts">
                {view.status.options.map((o) => (
                  <div key={o.method} className="flex justify-between gap-3">
                    <span className="text-slate-600">
                      {o.method === "ach" ? "Bank transfer" : "Card"}
                      {o.surchargeCents > 0 ? ` (includes ${centsToMoney(o.surchargeCents)} fee)` : o.method === "ach" ? " (no fee)" : ""}
                    </span>
                    <span className="font-medium tabular-nums text-slate-900">{centsToMoney(o.amountCents)}</span>
                  </div>
                ))}
                {payStateChip(view.status)?.label === "Checkout open" && (
                  <p className="mt-2 text-xs text-sky-700">The customer already has a checkout open and has not paid yet.</p>
                )}
              </div>
            )}
            <div className="space-y-2">
              <Label>Payment Link</Label>
              <div className="flex gap-2">
                <Input
                  value={paymentLink || ""}
                  readOnly
                  className="font-mono text-sm"
                  data-testid="input-payment-link"
                />
                <Button
                  variant="outline"
                  size="icon"
                  onClick={handleCopyLink}
                  data-testid="button-copy-link"
                >
                  {copied ? <Check className="h-4 w-4 text-green-600" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
            </div>

            {paymentLink && (
              <div className="flex items-center gap-2">
                <a
                  href={paymentLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm text-blue-600 hover:underline flex items-center gap-1"
                  data-testid="link-open-payment"
                >
                  <LinkIcon className="h-3 w-3" />
                  Open in new tab
                </a>
              </div>
            )}
          </div>

          <DialogFooter className="flex flex-col sm:flex-row gap-2">
            {customerPhone && (
              <Button
                variant="outline"
                onClick={handleSendViaText}
                disabled={isSendingText}
                className="w-full sm:w-auto"
                data-testid="button-send-text"
              >
                {isSendingText ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <MessageSquare className="h-4 w-4 mr-2" />
                )}
                Send via Text
              </Button>
            )}
            <Button
              onClick={() => setShowDialog(false)}
              className="w-full sm:w-auto"
              data-testid="button-close-payment-dialog"
            >
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
