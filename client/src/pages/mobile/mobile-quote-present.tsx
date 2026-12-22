import { useState, useEffect, useRef } from "react";
import { QuoteLineDescription } from "@/components/crm/quote-line-description";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useParams, useLocation } from "wouter";
import { X, FileText, Check, CheckCircle, Loader2, CreditCard, CheckCircle2, DollarSign, ExternalLink, Eye, EyeOff, Plus, Tag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { ONLINE_PAYMENTS_ENABLED, ONLINE_PAYMENTS_OFF_STAFF_MESSAGE } from "@shared/online-payments";
import { queryClient } from "@/lib/queryClient";
import { confirmStaffPayment, staffPayKey, staffTakePayment, useStaffPayment } from "@/components/payments/staff-payment";
import { centsToMoney } from "@shared/payment-status";
import { useRequireCrmAuth } from "@/hooks/use-require-crm-auth";
import ghvacLogo from "@assets/ghvac-logo.png";
import {
  BRAND_COLOR,
  COMPANY_INFO,
  groupLineItemsByOption,
  isDiscountLineItem,
  formatPresentationCurrency,
  formatPresentationDate,
  parseEquipmentImages,
  PresentationEquipmentImageGrid,
  getWhatsIncludedForOption,
  PresentationSignaturePad,
  type WhatsIncludedItem,
} from "@/components/quote-presentation";
import type { CrmQuote, CrmQuoteLineItem } from "@shared/schema";

type QuoteWithLineItems = Omit<CrmQuote, 'lineItems'> & {
  lineItems?: CrmQuoteLineItem[];
  customer?: { id: string; name: string; email?: string; phone?: string } | null;
  aiGeneratedQuote?: {
    quote_title?: string;
    package_description?: string;
    whats_included?: Array<{ category: string; items: string[] }>;
    best_for?: string;
    line_items?: Array<{ name: string; qty: number; price: number; description: string }>;
    financing_text?: string;
    warranties_and_terms?: string[];
    next_steps?: string[];
  } | null;
  quoteMode?: "single" | "options" | null;
};

export default function MobileQuotePresent() {
  const { id } = useParams<{ id: string }>();
  const [, navigate] = useLocation();
  const { toast } = useToast();
  useRequireCrmAuth();
  // Presentation rides in as a SHEET (create-page look): rounded top below
  // the status bar, X closes it with a slide-down back to the quote.
  const [sheetClosing, setSheetClosing] = useState(false);
  const sheetChrome = (closing: boolean) =>
    `fixed inset-x-0 bottom-0 z-[70] flex flex-col overflow-hidden rounded-t-3xl bg-white shadow-[0_-12px_48px_rgba(0,0,0,0.28)] ${closing ? "animate-out slide-out-to-bottom duration-200 fill-mode-forwards" : "animate-in slide-in-from-bottom duration-300"}`;

  const [selectedOption, setSelectedOption] = useState<string | null>(null);
  // Menu quotes: optional add-ons start UNSELECTED — the customer opts in.
  const [pickedIds, setPickedIds] = useState<Set<string>>(new Set());
  const [signature, setSignature] = useState("");
  const [printedName, setPrintedName] = useState("");
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [paymentLinkLoading, setPaymentLinkLoading] = useState(false);
  const [depositAmount, setDepositAmount] = useState<number>(0);
  const [depositPaidAt, setDepositPaidAt] = useState<Date | null>(null);
  const [depositVerifying, setDepositVerifying] = useState(false);

  // Quote types that require deposit payment
  const DEPOSIT_QUOTE_TYPES = ["custom_install", "proposal", "custom_service"];

  const { data: quote, isLoading, error } = useQuery<QuoteWithLineItems>({
    queryKey: ["/api/crm/quotes", id],
    queryFn: async () => {
      const res = await fetch(`/api/crm/quotes/${id}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch quote");
      return res.json();
    },
    enabled: !!id,
  });

  // Get deposit percentage from quote data (already fetched with CRM quote API)
  const depositPercentage = (quote as any)?.depositPercentage ?? 50;

  // Internal cost lines (worksheet build-up, labor, warranty reserve) never
  // show to the customer; the presenter can deliberately reveal them.
  const isInternalLine = (item: { customerVisible?: boolean | null; lineType?: string | null }) =>
    (item as any)?.customerVisible === false ||
    ((item as any)?.customerVisible !== true && (item?.lineType === "labor" || item?.lineType === "other"));
  const customerLineItems = (quote?.lineItems || []).filter((i: any) => !isInternalLine(i));
  const internalLineItems = (quote?.lineItems || []).filter((i: any) => isInternalLine(i));
  const internalCostsTotal = internalLineItems.reduce((sum: number, i: any) => sum + (parseFloat(String(i.lineTotal || 0)) || 0), 0);
  const [showInternal, setShowInternal] = useState(false);
  const displayLineItems = customerLineItems.length > 0 ? customerLineItems : (parseFloat(String(quote?.total || 0)) > 0 ? [{
    id: "sell-price",
    description: quote?.title || "Complete installation as specified",
    quantity: "1",
    unitPrice: String(quote?.total),
    lineTotal: String(quote?.total),
  } as any] : []);

  // Fetch financing link for deposit quotes
  const { data: financingData } = useQuery<{ financingLink: string; isDefault: boolean }>({
    queryKey: ["/api/app-settings/financing-link"],
    queryFn: async () => {
      const res = await fetch("/api/app-settings/financing-link", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch financing link");
      return res.json();
    },
    enabled: !!quote && DEPOSIT_QUOTE_TYPES.includes(quote?.quoteType?.toLowerCase() || ""),
  });

  // Check if quote already has deposit paid when loaded
  useEffect(() => {
    if (quote?.depositPaidAt) {
      setDepositPaidAt(new Date(quote.depositPaidAt));
      if (quote.depositAmount) {
        setDepositAmount(parseFloat(String(quote.depositAmount)));
      }
    }
    // Auto-select option if quote already has one selected
    if (quote?.selectedOption && !selectedOption) {
      setSelectedOption(quote.selectedOption);
    }
  }, [quote?.depositPaidAt, quote?.depositAmount, quote?.selectedOption, selectedOption]);

  // Re-opening an already-accepted menu quote: light up what the customer picked.
  const acceptedIdsFromQuote = (quote as any)?.acceptedLineItemIds;
  useEffect(() => {
    if (Array.isArray(acceptedIdsFromQuote) && acceptedIdsFromQuote.length > 0) {
      setPickedIds(new Set(acceptedIdsFromQuote));
    }
  }, [acceptedIdsFromQuote]);

  // Verify deposit payment - runs on redirect from Stripe AND when page loads with pending payment link
  const isDepositQuote = DEPOSIT_QUOTE_TYPES.includes(quote?.quoteType?.toLowerCase() || "");

  // ---- Menu quotes: any customer-visible line flagged "optional add-on"
  // turns the presentation into a pick-and-choose menu. Deposit and
  // options-mode quotes keep their existing flows untouched.
  const lineAmount = (i: any) => parseFloat(String(i?.lineTotal || 0)) || 0;
  const optionalItems = customerLineItems.filter((i: any) => i.isOptional === true);
  const requiredItems = customerLineItems.filter((i: any) => i.isOptional !== true);
  const isMenuQuote = !isDepositQuote && quote?.quoteMode !== "options" && optionalItems.length > 0;
  const requiredTotal = requiredItems.reduce((s: number, i: any) => s + lineAmount(i), 0);
  const pickedTotal = optionalItems.filter((i: any) => pickedIds.has(i.id)).reduce((s: number, i: any) => s + lineAmount(i), 0);
  const menuTotal = requiredTotal + pickedTotal;
  const togglePicked = (itemId: string) => {
    setPickedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };
  // Where the deposit stands, from the server: checkout open, bank transfer
  // clearing, or paid. It keeps checking while a checkout is open, so this
  // screen flips to "received" by itself when the customer pays in the
  // other tab. Nothing here is decided from the web address.
  const { data: depositView } = useStaffPayment("quote", quote?.id, {
    enabled: !!quote?.id && isDepositQuote && quote?.status !== "accepted" && !depositPaidAt,
  });
  const depositState = depositView?.status.state;
  const depositAttempt = depositView?.status.attempt;

  useEffect(() => {
    if (depositState !== "paid" || depositPaidAt) return;
    setDepositPaidAt(new Date(depositView?.status.paidAt || depositAttempt?.paidAt || Date.now()));
    if (depositAttempt) setDepositAmount(depositAttempt.baseCents / 100);
    toast({ title: "Payment received", description: "The deposit has been received and the quote is accepted." });
    queryClient.invalidateQueries({ queryKey: ["/api/crm/quotes", id] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depositState]);

  // A quote that once had a reusable link from before the fix: ask the
  // processor once whether that link was paid.
  const legacyCheckedRef = useRef(false);
  useEffect(() => {
    if (legacyCheckedRef.current) return;
    if (!quote?.id || !isDepositQuote || quote?.status === "accepted" || depositPaidAt || !quote?.stripePaymentLinkId) return;
    legacyCheckedRef.current = true;
    setDepositVerifying(true);
    confirmStaffPayment("quote", quote.id)
      .then((next) => queryClient.setQueryData(staffPayKey("quote", quote.id), next))
      .catch(() => {})
      .finally(() => setDepositVerifying(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote?.id, quote?.stripePaymentLinkId, isDepositQuote, depositPaidAt]);

  const acceptInPersonMutation = useMutation({
    mutationFn: async (data: { signatureImage: string; signerName: string; selectedOption?: string | null }) => {
      const res = await fetch(`/api/crm/quotes/${id}/accept-in-person`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(data),
      });
      const result = await res.json();
      if (!res.ok) {
        throw new Error(result.error || result.message || "Failed to accept quote");
      }
      return result;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/crm/quotes", id] });
      queryClient.invalidateQueries({ queryKey: ["/api/crm/quotes"] });
      queryClient.invalidateQueries({ queryKey: ["/api/crm/dashboard/analytics"] });
      toast({ title: "Quote Accepted!", description: "The client has successfully accepted the quote." });
      navigate(`/mobile/quotes/${id}`);
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message || "Failed to accept quote", variant: "destructive" });
    },
    onSettled: () => {
      // Always refresh quote data after mutation attempt to catch any status changes
      queryClient.invalidateQueries({ queryKey: ["/api/crm/quotes", id] });
    },
  });

  // Menu accept: records the picks + signature server-side, which spins up the
  // invoice for the accepted total — we land straight on it to collect.
  const presentAcceptMutation = useMutation({
    mutationFn: async (data: { selectedLineItemIds: string[]; signatureDataUrl: string; signerName: string }) => {
      const res = await fetch(`/api/mobile/quotes/${id}/present-accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(data),
      });
      const result = await res.json();
      if (!res.ok) {
        throw new Error(result.error || result.message || "Failed to accept quote");
      }
      return result;
    },
    onSuccess: (result: { invoiceId?: string; invoiceNumber?: string }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/crm/quotes", id] });
      queryClient.invalidateQueries({ queryKey: ["/api/crm/quotes"] });
      queryClient.invalidateQueries({ queryKey: ["/api/crm/invoices"] });
      queryClient.invalidateQueries({ queryKey: ["/api/crm/dashboard/analytics"] });
      toast({
        title: "Quote Accepted!",
        description: result.invoiceNumber
          ? `Invoice ${result.invoiceNumber} is ready to collect.`
          : "The client's picks were recorded.",
      });
      if (result.invoiceId) navigate(`/mobile/invoices/${result.invoiceId}`);
      else navigate(`/mobile/quotes/${id}`);
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message || "Failed to accept quote", variant: "destructive" });
      queryClient.invalidateQueries({ queryKey: ["/api/crm/quotes", id] });
    },
  });

  const handleAcceptQuote = () => {
    if (!signature) {
      toast({ title: "Signature Required", description: "Please have the client sign above.", variant: "destructive" });
      return;
    }
    if (!printedName.trim()) {
      toast({ title: "Name Required", description: "Please enter the client's printed name.", variant: "destructive" });
      return;
    }
    if (!agreedToTerms) {
      toast({ title: "Terms Required", description: "Please agree to the terms and conditions.", variant: "destructive" });
      return;
    }
    if (quote?.quoteMode === "options" && !selectedOption) {
      toast({ title: "Selection Required", description: "Please select one of the available options.", variant: "destructive" });
      return;
    }

    if (isMenuQuote) {
      if (menuTotal <= 0) {
        toast({ title: "Nothing Selected", description: "Pick at least one item before accepting.", variant: "destructive" });
        return;
      }
      presentAcceptMutation.mutate({
        selectedLineItemIds: Array.from(pickedIds),
        signatureDataUrl: signature,
        signerName: printedName.trim(),
      });
      return;
    }

    acceptInPersonMutation.mutate({
      signatureImage: signature,
      signerName: printedName.trim(),
      selectedOption: selectedOption,
    });
  };

  const handleBack = () => {
    setSheetClosing(true);
    setTimeout(() => navigate(`/mobile/quotes/${id}`), 190);
  };

  const handleExit = handleBack;

  const handlePayDeposit = async () => {
    if (!quote?.id) return;
    if (!ONLINE_PAYMENTS_ENABLED) {
      toast({ title: "Online payments are off", description: ONLINE_PAYMENTS_OFF_STAFF_MESSAGE, variant: "destructive" });
      return;
    }
    
    // Validate signature and name before proceeding to payment
    if (!signature) {
      toast({ title: "Signature Required", description: "Please have the client sign above.", variant: "destructive" });
      return;
    }
    if (!printedName.trim()) {
      toast({ title: "Name Required", description: "Please enter the client's printed name.", variant: "destructive" });
      return;
    }
    if (!agreedToTerms) {
      toast({ title: "Terms Required", description: "Please agree to the terms and conditions.", variant: "destructive" });
      return;
    }
    if (quote?.quoteMode === "options" && !selectedOption) {
      toast({ title: "Selection Required", description: "Please select one of the available options.", variant: "destructive" });
      return;
    }
    
    // Opens the single-use deposit checkout in a new tab. The server refuses
    // if the deposit is already paid or a bank transfer is still clearing.
    setPaymentLinkLoading(true);
    try {
      const reply = await staffTakePayment("quote", quote.id, {
        selectedOption,
        signatureImage: signature,
        signerName: printedName.trim(),
        via: "field",
      });
      if (reply?.status) {
        queryClient.setQueryData(staffPayKey("quote", quote.id), (prev: any) =>
          prev ? { ...prev, status: reply.status } : { status: reply.status, payPageUrl: null, history: [] },
        );
      }
    } finally {
      setPaymentLinkLoading(false);
    }
  };

  const handleApplyFinancing = () => {
    if (!financingData?.financingLink) {
      toast({ 
        title: "Financing Unavailable", 
        description: "Financing link is not configured. Please contact support.", 
        variant: "destructive" 
      });
      return;
    }
    window.open(financingData.financingLink, '_blank');
  };

  if (isLoading) {
    return (
      <div className={sheetChrome(false)} style={{ top: "env(safe-area-inset-top)" }}>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="flex items-center justify-between mb-4">
            <Skeleton className="h-10 w-24" />
            <Skeleton className="h-10 w-20" />
          </div>
          <Skeleton className="h-24 w-40 mx-auto mb-6" />
          <Skeleton className="h-40 w-full mb-4" />
          <Skeleton className="h-64 w-full mb-4" />
          <Skeleton className="h-48 w-full" />
        </div>
      </div>
    );
  }

  if (error || !quote) {
    return (
      <div className={sheetChrome(false)} style={{ top: "env(safe-area-inset-top)" }}>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-4">
          <p className="text-slate-600 mb-4">Unable to load quote</p>
          <Button onClick={handleBack} data-testid="button-back-error">
            Go Back
          </Button>
        </div>
      </div>
    );
  }

  // "converted" = menu accept already ran (quote signed + invoiced) — it is
  // just as final as a plain acceptance.
  const isAlreadyAccepted = quote.status === "accepted" || quote.status === "converted";

  return (
    <div className={sheetChrome(sheetClosing)} style={{ top: "env(safe-area-inset-top)" }} data-testid="mobile-quote-present">
      <div className="min-h-0 flex-1 overflow-y-auto" style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 16px)" }}>
        <div className="sticky top-0 z-10 bg-white border-b border-slate-200 px-4 py-3 flex items-center justify-between">
          {/* X top-left — the only way out, like the create pages */}
          <button
            onClick={handleBack}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition-transform active:scale-90"
            aria-label="Close"
            data-testid="button-back"
          >
            <X className="h-5 w-5" />
          </button>
          <div className="flex items-center gap-1.5">
            {internalLineItems.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowInternal((v) => !v)}
                className={`min-h-[44px] ${showInternal ? "border-amber-400 bg-amber-50 text-amber-800" : ""}`}
                data-testid="button-toggle-internal"
              >
                {showInternal ? <Eye className="h-4 w-4 mr-1" /> : <EyeOff className="h-4 w-4 mr-1" />}
                Internal
              </Button>
            )}
          </div>
        </div>

        <div className="px-4 py-6 space-y-6">
          <div className="flex justify-center py-4">
            <img 
              src={ghvacLogo} 
              alt={COMPANY_INFO.name}
              className="h-20 w-auto object-contain"
              data-testid="img-company-logo"
            />
          </div>

          <Card className="shadow-md border-0">
            <CardHeader className="text-white" style={{ backgroundColor: BRAND_COLOR }}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <FileText className="h-5 w-5" />
                  <CardTitle className="text-lg">Quote #{quote.quoteNumber}</CardTitle>
                </div>
                <span className="text-sm opacity-90">{formatPresentationDate(quote.createdAt)}</span>
              </div>
            </CardHeader>
            <CardContent className="py-5 space-y-5">
              <div className="bg-slate-50 rounded-lg p-4">
                <h3 className="font-semibold text-slate-700 mb-2 text-sm uppercase tracking-wide">Prepared For</h3>
                <p className="font-medium text-slate-900 text-lg">{quote.customerName || quote.customer?.name}</p>
                {quote.serviceAddress && (
                  <p className="text-slate-600 text-sm mt-1">{quote.serviceAddress}</p>
                )}
              </div>

              {quote.quoteMode === "options" && quote.lineItems ? (
                <>
                  <div>
                    <h3 className="text-lg font-semibold text-slate-900 mb-2">Your Home Comfort Options</h3>
                    <p className="text-sm text-slate-600">
                      Please review the options below and select the one that best fits your needs.
                    </p>
                  </div>

                  <div className="space-y-4">
                    {groupLineItemsByOption(customerLineItems).map((option) => {
                      const isSelected = selectedOption === option.tag;
                      const whatsIncluded = getWhatsIncludedForOption(
                        option.tag, 
                        quote.aiGeneratedQuote?.whats_included as WhatsIncludedItem[] | undefined
                      );
                      return (
                        <div 
                          key={option.tag} 
                          onClick={() => !isAlreadyAccepted && setSelectedOption(option.tag)}
                          className={`border-2 rounded-lg overflow-hidden transition-all ${
                            isAlreadyAccepted ? "cursor-default" : "cursor-pointer"
                          } ${
                            isSelected 
                              ? "border-[#711419] ring-2 ring-[#711419]/20 shadow-md" 
                              : "border-slate-200 hover:border-slate-400"
                          }`}
                          data-testid={`option-${option.tag.toLowerCase().replace(/\s+/g, "-")}`}
                        >
                          <div className={`px-4 py-4 flex justify-between items-center ${isSelected ? "bg-blue-50" : "bg-gray-50"}`}>
                            <div className="flex items-center gap-3">
                              <div className={`w-6 h-6 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${
                                isSelected ? "border-[#711419] bg-[#711419]" : "border-slate-400"
                              }`}>
                                {isSelected && <div className="w-2.5 h-2.5 rounded-full bg-white" />}
                              </div>
                              <span className="font-semibold text-slate-900 text-base">{option.tag}</span>
                            </div>
                            <div className="text-right">
                              {option.discountTotal > 0 && (
                                <div className="text-sm text-slate-400 line-through">{formatPresentationCurrency(option.subtotal)}</div>
                              )}
                              <span className="text-lg font-bold" style={{ color: BRAND_COLOR }}>
                                {formatPresentationCurrency(option.total)}
                              </span>
                              {option.discountTotal > 0 && (
                                <div className="text-xs font-semibold text-emerald-700">
                                  You save {formatPresentationCurrency(option.discountTotal)}
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="p-4 bg-white">
                            {whatsIncluded.categoryTitle && (
                              <div className="mb-3 pb-2 border-b border-slate-200">
                                <p className="font-semibold text-slate-800 text-sm">{whatsIncluded.categoryTitle}</p>
                              </div>
                            )}
                            
                            {option.items.map((item) => {
                              // Discount lines: labeled savings row, no qty —
                              // always visible even under an AI category title.
                              if (isDiscountLineItem(item)) {
                                return (
                                  <div key={item.id} className="py-2 border-b border-slate-100 last:border-0">
                                    <div className="flex justify-between items-center gap-2 text-sm">
                                      <span className="flex items-center gap-1.5 font-medium text-emerald-700">
                                        <Tag className="h-3.5 w-3.5 shrink-0" />
                                        {item.description}
                                      </span>
                                      <span className="font-semibold text-emerald-700 tabular-nums">
                                        {formatPresentationCurrency(item.lineTotal)}
                                      </span>
                                    </div>
                                  </div>
                                );
                              }
                              const equipmentImages = parseEquipmentImages(item.imageUrl);
                              return (
                                <div key={item.id} className="py-2 border-b border-slate-100 last:border-0">
                                  <div className="flex flex-col gap-2">
                                    {equipmentImages ? (
                                      <div className="flex-shrink-0">
                                        <PresentationEquipmentImageGrid images={equipmentImages} />
                                      </div>
                                    ) : item.imageUrl && !item.imageUrl.startsWith('{') && (
                                      <div className="flex-shrink-0">
                                        <img 
                                          src={item.imageUrl} 
                                          alt={item.description}
                                          className="w-16 h-16 object-cover rounded-lg border border-slate-200"
                                          onError={(e) => { e.currentTarget.style.display = 'none'; }}
                                        />
                                      </div>
                                    )}
                                    <div className="flex-1 min-w-0">
                                      {!whatsIncluded.categoryTitle && (
                                        <QuoteLineDescription text={item.description} titleClassName="font-medium text-slate-800 text-sm" />
                                      )}
                                      {item.partNumber && (
                                        <div className="text-xs text-slate-500">Part #: {item.partNumber}</div>
                                      )}
                                      <div className="flex justify-between items-center mt-1 text-sm text-slate-600">
                                        <span>Qty: {parseFloat(item.quantity || "1")}</span>
                                        <span className="font-medium text-slate-800">{formatPresentationCurrency(item.lineTotal)}</span>
                                      </div>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                            
                            {whatsIncluded.items.length > 0 && (
                              <div className="mt-3 pt-3 border-t border-slate-200">
                                <p className="text-xs font-semibold text-slate-600 mb-2 uppercase tracking-wide">What's Included:</p>
                                <ul className="space-y-1">
                                  {whatsIncluded.items.map((incItem, idx) => (
                                    <li key={idx} className="flex items-start gap-2 text-sm text-slate-600">
                                      <span className="text-[#711419] mt-0.5">•</span>
                                      <span>{incItem}</span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {!isAlreadyAccepted && (
                    selectedOption ? (
                      <div className="bg-green-50 border border-green-200 rounded-lg p-4 text-center">
                        <p className="text-green-800 font-medium">
                          Selected: <strong>{selectedOption}</strong>
                        </p>
                      </div>
                    ) : (
                      <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-center">
                        <p className="text-amber-800 font-medium">
                          Please select one of the options above to continue.
                        </p>
                      </div>
                    )
                  )}
                </>
              ) : isMenuQuote ? (
                <>
                  <div>
                    <h3 className="text-lg font-semibold text-slate-900 mb-2">Build Your Service</h3>
                    <p className="text-sm text-slate-600">
                      Tap any add-on to include it — your total updates as you choose.
                    </p>
                  </div>

                  {requiredItems.length > 0 && (
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Included</p>
                      <div className="space-y-2.5">
                        {requiredItems.map((item: any) => (
                          <div key={item.id} className="border rounded-lg p-3 bg-slate-50" data-testid={`menu-required-${item.id}`}>
                            <div className="flex items-start gap-3">
                              <div className="mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-slate-200">
                                <Check className="h-3.5 w-3.5 text-slate-500" />
                              </div>
                              <div className="min-w-0 flex-1">
                                <QuoteLineDescription text={item.description} titleClassName="text-sm font-medium text-slate-800 break-words" />
                                <div className="mt-1 flex items-center justify-between text-sm">
                                  <span className="text-slate-500">Qty: {parseFloat(item.quantity || "1")}</span>
                                  <span className="font-semibold text-slate-800">{formatPresentationCurrency(item.lineTotal || "0")}</span>
                                </div>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div>
                    <p className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Optional add-ons — your choice</p>
                    <div className="space-y-2.5">
                      {optionalItems.map((item: any) => {
                        const picked = pickedIds.has(item.id);
                        return (
                          <button
                            type="button"
                            key={item.id}
                            onClick={() => !isAlreadyAccepted && togglePicked(item.id)}
                            className={`w-full text-left border-2 rounded-lg p-3 transition-all ${isAlreadyAccepted ? "cursor-default" : "active:scale-[0.99]"} ${
                              picked ? "border-[#711419] ring-2 ring-[#711419]/15 bg-[#711419]/[0.04]" : "border-slate-200 bg-white"
                            }`}
                            data-testid={`menu-optional-${item.id}`}
                          >
                            <div className="flex items-start gap-3">
                              <div className={`mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full border-2 transition-colors ${
                                picked ? "border-[#711419] bg-[#711419]" : "border-slate-300 bg-white"
                              }`}>
                                {picked ? <Check className="h-3.5 w-3.5 text-white" /> : <Plus className="h-3.5 w-3.5 text-slate-400" />}
                              </div>
                              <div className="min-w-0 flex-1">
                                <QuoteLineDescription text={item.description} titleClassName="text-sm font-medium text-slate-800 break-words" />
                                <div className="mt-1 flex items-center justify-between text-sm">
                                  <span className="text-slate-500">Qty: {parseFloat(item.quantity || "1")}</span>
                                  <span className="font-bold" style={{ color: BRAND_COLOR }}>+{formatPresentationCurrency(item.lineTotal || "0")}</span>
                                </div>
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="mt-6 border-t pt-4 space-y-1.5">
                    {requiredItems.length > 0 && (
                      <div className="flex justify-between text-sm text-slate-600">
                        <span>Included services</span>
                        <span>{formatPresentationCurrency(requiredTotal)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-sm text-slate-600">
                      <span>Add-ons ({pickedIds.size} of {optionalItems.length})</span>
                      <span>{formatPresentationCurrency(pickedTotal)}</span>
                    </div>
                    <div className="flex justify-between border-t pt-2 text-lg font-semibold">
                      <span>Your Total</span>
                      <span style={{ color: BRAND_COLOR }} data-testid="menu-live-total">{formatPresentationCurrency(menuTotal)}</span>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <h3 className="text-lg font-semibold text-slate-900 mb-4">Quote Details</h3>
                    {displayLineItems.length > 0 ? (
                      <div className="space-y-3">
                        {displayLineItems.map((item) => (
                          <div
                            key={item.id}
                            className="border rounded-lg p-3 bg-slate-50"
                            data-testid={`line-item-${item.id}`}
                          >
                            <div className="mb-2"><QuoteLineDescription text={item.description} titleClassName="font-medium text-slate-800 text-sm break-words" /></div>
                            <div className="flex justify-between items-center text-sm text-slate-600">
                              <span>Qty: {item.quantity || 1}</span>
                              {item.unitPrice && (
                                <span>{formatPresentationCurrency(item.unitPrice)} each</span>
                              )}
                            </div>
                            <div className="flex justify-end mt-2 pt-2 border-t border-slate-200">
                              <span className="font-bold text-base" style={{ color: BRAND_COLOR }}>
                                {formatPresentationCurrency(item.lineTotal || "0")}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-center text-slate-500 py-8">
                        No line items
                      </div>
                    )}

                    <div className="mt-6 border-t pt-4">
                      <div className="flex justify-between text-lg font-semibold">
                        <span>Total</span>
                        <span style={{ color: BRAND_COLOR }}>{formatPresentationCurrency(quote.total)}</span>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {showInternal && internalLineItems.length > 0 && (
            <Card className="shadow-md border-2 border-amber-300 bg-amber-50/60" data-testid="present-internal-costs">
              <CardContent className="py-4">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="font-semibold text-amber-900">Internal costs</h3>
                  <span className="rounded-[3px] bg-amber-200 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-900">Internal only</span>
                </div>
                <div className="space-y-2">
                  {internalLineItems.map((item: any) => (
                    <div key={item.id} className="flex justify-between text-sm">
                      <span className="text-slate-700 mr-3 break-words">{item.description}</span>
                      <span className="font-medium text-slate-900 whitespace-nowrap">{formatPresentationCurrency(item.lineTotal || "0")}</span>
                    </div>
                  ))}
                  <div className="flex justify-between border-t border-amber-200 pt-2 text-sm font-semibold text-amber-900">
                    <span>Total internal costs</span>
                    <span>{formatPresentationCurrency(internalCostsTotal)}</span>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {isAlreadyAccepted ? (
            <Card className="shadow-md border-0">
              <CardContent className="py-12 text-center">
                <div className="w-16 h-16 mx-auto mb-4 bg-green-100 rounded-full flex items-center justify-center">
                  <CheckCircle className="h-10 w-10 text-green-600" />
                </div>
                <h2 className="text-xl font-bold text-slate-900 mb-2">Quote Already Approved</h2>
                <p className="text-slate-600 mb-4">
                  Quote #{quote.quoteNumber} was already accepted
                  {quote.signerName && ` by ${quote.signerName}`}.
                </p>
                <p className="text-sm text-slate-500">
                  This quote has already been approved and cannot be signed again.
                </p>
              </CardContent>
            </Card>
          ) : (
            <Card className="shadow-md border-0">
              <CardHeader>
                <CardTitle className="text-lg">Accept Quote</CardTitle>
              </CardHeader>
              <CardContent className="space-y-6">
                <PresentationSignaturePad onSignatureChange={setSignature} />

                <div className="space-y-2">
                  <Label htmlFor="printed-name">Printed Name</Label>
                  <Input
                    id="printed-name"
                    value={printedName}
                    onChange={(e) => setPrintedName(e.target.value)}
                    placeholder="Enter your full name"
                    className="min-h-[44px]"
                    data-testid="input-printed-name"
                  />
                </div>

                <div className="flex items-start space-x-3">
                  <Checkbox 
                    id="terms-checkbox" 
                    checked={agreedToTerms}
                    onCheckedChange={(checked) => setAgreedToTerms(checked === true)}
                    className="mt-0.5"
                    data-testid="checkbox-terms"
                  />
                  <label 
                    htmlFor="terms-checkbox" 
                    className="text-sm text-slate-600 leading-tight cursor-pointer"
                  >
                    I agree to the terms and conditions of this quote. I authorize the work described above to be performed 
                    and agree to pay the total amount upon completion of the work.
                  </label>
                </div>

                {isDepositQuote && agreedToTerms ? (
                  <div className="border-t border-slate-200 pt-4 mt-4">
                    {depositVerifying ? (
                      <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-center">
                        <div className="flex items-center justify-center gap-2">
                          <Loader2 className="h-5 w-5 text-blue-700 animate-spin" />
                          <span className="text-blue-800 font-medium">Verifying payment...</span>
                        </div>
                      </div>
                    ) : depositPaidAt ? (
                      <div className="bg-green-50 border border-green-200 rounded-lg p-4">
                        <div className="flex items-center justify-center gap-2 mb-3">
                          <CheckCircle2 className="h-6 w-6 text-green-700" />
                          <h4 className="font-semibold text-green-800 text-lg">Quote Accepted!</h4>
                        </div>
                        <div className="bg-white rounded-lg p-4 border border-green-200 mb-3">
                          <p className="text-green-800 font-medium text-center mb-2">
                            Your {formatPresentationCurrency(depositAmount)} deposit has been received.
                          </p>
                          {(quote?.selectedOption || selectedOption) && (
                            <div className="border-t border-green-100 pt-3 mt-3">
                              <p className="text-sm text-slate-600 text-center">
                                Selected Package:
                              </p>
                              <p className="font-bold text-slate-800 text-center text-lg">
                                {quote?.selectedOption || selectedOption}
                              </p>
                            </div>
                          )}
                          <p className="text-xs text-slate-500 text-center mt-3">
                            Payment received on {depositPaidAt ? formatPresentationDate(depositPaidAt.toISOString()) : ''}
                          </p>
                        </div>
                        <p className="text-sm text-green-700 text-center">
                          The quote has been accepted. The remaining balance will be due upon completion.
                        </p>
                      </div>
                    ) : depositState === "processing" ? (
                      <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-center" data-testid="deposit-processing">
                        <h4 className="font-semibold text-amber-900">
                          Bank transfer received{depositAttempt ? ` — ${centsToMoney(depositAttempt.amountCents)}` : ""}
                        </h4>
                        <p className="mt-1 text-sm text-amber-800">
                          It clears in 3 to 5 business days. <span className="font-semibold">Do not collect again.</span> The quote is accepted when it clears.
                        </p>
                      </div>
                    ) : depositState === "confirming" ? (
                      <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-center" data-testid="deposit-confirming">
                        <div className="flex items-center justify-center gap-2">
                          <Loader2 className="h-5 w-5 text-blue-700 animate-spin" />
                          <span className="text-blue-800 font-medium">Confirming the payment…</span>
                        </div>
                        <p className="mt-1 text-sm text-blue-800">This updates by itself. Do not collect again.</p>
                      </div>
                    ) : (
                      <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-center">
                        <div className="flex items-center justify-center gap-2 mb-2">
                          <CreditCard className="h-5 w-5 text-amber-700" />
                          <h4 className="font-semibold text-amber-800">{depositPercentage}% Deposit Required</h4>
                        </div>
                        <p className="text-sm text-amber-700 mb-4">
                          A {depositPercentage}% deposit is required before accepting this quote.
                        </p>
                        
                        <div className="space-y-3">
                          <Button
                            onClick={handlePayDeposit}
                            disabled={paymentLinkLoading || (quote.quoteMode === "options" && !selectedOption)}
                            className="w-full min-h-[56px] text-lg bg-green-600 hover:bg-green-700"
                            data-testid="button-pay-deposit"
                          >
                            {paymentLinkLoading ? (
                              <>
                                <Loader2 className="h-5 w-5 mr-2 animate-spin" />
                                Opening secure checkout…
                              </>
                            ) : (
                              <>
                                <CreditCard className="h-5 w-5 mr-2" />
                                {depositState === "checkout_open" ? "Reopen Deposit Checkout" : "Pay Deposit via Stripe"}
                              </>
                            )}
                          </Button>
                          {depositState === "checkout_open" && (
                            <p className="text-xs text-amber-700" data-testid="deposit-checkout-open">
                              <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />
                              Checkout is open in another tab. Waiting for the payment; it can only be paid once.
                            </p>
                          )}
                          
                          <div className="flex items-center gap-3 my-2">
                            <div className="flex-1 h-px bg-amber-300" />
                            <span className="text-xs text-amber-700 font-medium">OR</span>
                            <div className="flex-1 h-px bg-amber-300" />
                          </div>
                          
                          <Button
                            onClick={handleApplyFinancing}
                            disabled={quote.quoteMode === "options" && !selectedOption}
                            variant="outline"
                            className="w-full min-h-[56px] text-lg border-amber-400 text-amber-800 hover:bg-amber-100"
                            data-testid="button-apply-financing"
                          >
                            <DollarSign className="h-5 w-5 mr-2" />
                            Apply for Financing
                            <ExternalLink className="h-4 w-4 ml-2" />
                          </Button>
                        </div>
                        
                        <p className="text-xs text-amber-600 mt-3">Stripe payments are processed securely. Financing opens in a new tab.</p>
                      </div>
                    )}
                  </div>
                ) : isDepositQuote ? null : (
                  <Button
                    onClick={handleAcceptQuote}
                    disabled={acceptInPersonMutation.isPending || presentAcceptMutation.isPending}
                    className="w-full min-h-[56px] text-lg"
                    style={{ backgroundColor: BRAND_COLOR }}
                    data-testid="button-accept-quote"
                  >
                    {acceptInPersonMutation.isPending || presentAcceptMutation.isPending ? (
                      <>
                        <Loader2 className="h-5 w-5 mr-2 animate-spin" />
                        Processing...
                      </>
                    ) : (
                      <>
                        <CheckCircle className="h-5 w-5 mr-2" />
                        {isMenuQuote ? `Accept — ${formatPresentationCurrency(menuTotal)}` : "Accept Quote"}
                      </>
                    )}
                  </Button>
                )}
              </CardContent>
            </Card>
          )}

          <div className="text-center py-4">
            <p className="text-xs text-slate-500">
              {COMPANY_INFO.name} | {COMPANY_INFO.phone}
            </p>
            <p className="text-xs text-slate-400 mt-1">
              {COMPANY_INFO.address}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
