import { monthlyFinancing } from "@/lib/financing";
import { QuoteLineDescription } from "@/components/crm/quote-line-description";
import { useState, useRef, useEffect, useCallback } from "react";
import { useParams } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { sanitizeHtml } from "@/lib/sanitize-html";
import { CheckCircle2, FileText, AlertCircle, Loader2, CreditCard, ExternalLink, Landmark, Lock, Tag } from "lucide-react";
import { isDiscountLineItem, summarizeOptionItems } from "@/components/quote-presentation";
import { surchargeFor, surchargeLabel, type PaymentMethod } from "@shared/payment-fees";
import { centsToMoney } from "@shared/payment-status";
import { PaymentStatusPanel } from "@/components/payments/payment-status-panel";
import { OFFICE_PHONE, ONLINE_PAYMENTS_OFF_MESSAGE } from "@shared/online-payments";
import { payEndpoints, usePayment } from "@/lib/payments";
import type { CrmQuote, CrmQuoteLineItem } from "@shared/schema";
import ghvacLogo from "@assets/ghvac-logo.png";

const BRAND_COLOR = "#711419";
const BRAND_NAME = "Giesbrecht HVAC";

function BrandLogo() {
  return (
    <div className="flex justify-center mb-6 py-6">
      <img 
        src={ghvacLogo} 
        alt="Giesbrecht HVAC" 
        className="h-20 sm:h-24 w-auto object-contain"
      />
    </div>
  );
}

interface PublicQuoteData {
  quote: CrmQuote & { depositPercentage?: number };
  lineItems: CrmQuoteLineItem[];
}

type ExtendedLineItem = CrmQuoteLineItem;

interface OptionGroup {
  tag: string;
  items: ExtendedLineItem[];
  /** Net price of the option (discount lines included). */
  total: number;
  /** Price before discounts. */
  subtotal: number;
  /** Total discount on this option, as a positive number. */
  discountTotal: number;
}

const PACKAGE_LEVEL_ORDER = ["Best", "Better", "Good", "Budget"];

function getOptionSortOrder(tag: string): number {
  const lowerTag = tag.toLowerCase();
  for (let i = 0; i < PACKAGE_LEVEL_ORDER.length; i++) {
    const level = PACKAGE_LEVEL_ORDER[i].toLowerCase();
    if (lowerTag === level || lowerTag.startsWith(level)) {
      return i;
    }
  }
  return PACKAGE_LEVEL_ORDER.length;
}

function groupLineItemsByOption(lineItems: CrmQuoteLineItem[]): OptionGroup[] {
  const groups = new Map<string, CrmQuoteLineItem[]>();
  // Untagged lines are SHARED — included with every option. They must show
  // in each card and count toward each displayed total, because the deposit
  // charge math includes them (dropping them here once hid lines the
  // customer was actually being charged for).
  const shared: CrmQuoteLineItem[] = [];

  lineItems.forEach(item => {
    const tag = item.optionTag;
    if (!tag) {
      shared.push(item);
      return;
    }
    if (!groups.has(tag)) {
      groups.set(tag, []);
    }
    groups.get(tag)!.push(item);
  });

  return Array.from(groups.entries())
    .map(([tag, items]) => {
      const all = [...items, ...shared];
      return { tag, items: all, ...summarizeOptionItems(all) };
    })
    .sort((a, b) => getOptionSortOrder(a.tag) - getOptionSortOrder(b.tag));
}

function formatCurrency(value: string | number): string {
  const num = typeof value === "string" ? parseFloat(value.replace(/[^0-9.-]/g, "")) : value;
  if (isNaN(num)) return String(value);
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(num);
}

// Estimated monthly payment with approved financing — computed from the
// GreenSky program in @/lib/financing so every surface agrees.

function formatDate(dateString: string | Date | null | undefined): string {
  if (!dateString) return "N/A";
  const date = new Date(dateString);
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);
}

interface EquipmentImages {
  outdoor?: string;
  coil?: string;
  furnace?: string;
  thermostat?: string;
}

function parseEquipmentImages(imageUrl: string | null | undefined): EquipmentImages | null {
  if (!imageUrl) return null;
  try {
    const parsed = JSON.parse(imageUrl);
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed as EquipmentImages;
    }
    return null;
  } catch {
    return null;
  }
}

function EquipmentImageGrid({ images }: { images: EquipmentImages }) {
  const imageItems = [
    { key: 'outdoor', url: images.outdoor, label: 'Outdoor' },
    { key: 'coil', url: images.coil, label: 'Coil' },
    { key: 'furnace', url: images.furnace, label: 'Indoor' },
    { key: 'thermostat', url: images.thermostat, label: 'T-stat' },
  ].filter(item => item.url);

  if (imageItems.length === 0) return null;

  return (
    <div className={`grid ${imageItems.length <= 2 ? 'grid-cols-2' : 'grid-cols-4'} gap-1`}>
      {imageItems.map(item => (
        <div key={item.key} className="flex flex-col items-center">
          <img
            src={item.url}
            alt={item.label}
            className="w-12 h-12 object-contain border border-slate-200 rounded bg-white"
            onError={(e) => { e.currentTarget.style.display = 'none'; }}
          />
          <span className="text-[10px] text-slate-500 mt-0.5">{item.label}</span>
        </div>
      ))}
    </div>
  );
}

interface WhatsIncludedItem {
  category: string;
  items: string[];
}

interface WhatsIncludedResult {
  categoryTitle: string;
  items: string[];
}

function getWhatsIncludedForOption(
  optionTag: string, 
  whatsIncluded: WhatsIncludedItem[] | undefined
): WhatsIncludedResult {
  if (!whatsIncluded || !Array.isArray(whatsIncluded)) return { categoryTitle: "", items: [] };
  
  const normalizedTag = optionTag.toLowerCase().trim();
  
  const match = whatsIncluded.find(item => {
    const normalizedCategory = item.category.toLowerCase();
    return normalizedCategory.includes(normalizedTag) || 
           normalizedCategory.startsWith(normalizedTag);
  });
  
  return {
    categoryTitle: match?.category || "",
    items: match?.items || []
  };
}

function SignaturePad({ onSignatureChange }: { onSignatureChange: (dataUrl: string) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [isDrawing, setIsDrawing] = useState(false);
  const [hasSignature, setHasSignature] = useState(false);
  const hasSigRef = useRef(false);

  // Convert a pointer event to canvas-space coordinates. The backing store is
  // sized to the displayed size (× device pixel ratio), so we scale the CSS
  // offset by the ratio of backing pixels to displayed pixels — this keeps the
  // ink exactly under the cursor/finger regardless of how the canvas is sized.
  const getPos = (e: React.MouseEvent | React.TouchEvent) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const p = "touches" in e ? e.touches[0] : e;
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return { x: (p.clientX - rect.left) * scaleX, y: (p.clientY - rect.top) * scaleY };
  };

  const lineWidth = () => 2 * (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);

  const startDrawing = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    if ("touches" in e) e.preventDefault();
    setIsDrawing(true);
    const { x, y } = getPos(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
  }, []);

  const draw = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    if (!isDrawing) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    if ("touches" in e) e.preventDefault();
    const { x, y } = getPos(e);
    ctx.lineTo(x, y);
    ctx.strokeStyle = "#000";
    ctx.lineWidth = lineWidth();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();
    setHasSignature(true);
    hasSigRef.current = true;
  }, [isDrawing]);

  const stopDrawing = useCallback(() => {
    setIsDrawing(false);
    const canvas = canvasRef.current;
    if (canvas && hasSignature) {
      onSignatureChange(canvas.toDataURL("image/png"));
    }
  }, [hasSignature, onSignatureChange]);

  const clearSignature = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    setHasSignature(false);
    hasSigRef.current = false;
    onSignatureChange("");
  };

  // Size the canvas backing store to its displayed size (DPR-aware) so drawing
  // stays aligned and crisp. Re-fits on resize, preserving any existing ink.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const fit = () => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      if (canvas.width === w && canvas.height === h) return;
      const prev = hasSigRef.current ? canvas.toDataURL("image/png") : null;
      canvas.width = w;
      canvas.height = h;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, w, h);
      if (prev) {
        const img = new Image();
        img.onload = () => ctx.drawImage(img, 0, 0, w, h);
        img.src = prev;
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, []);

  return (
    <div className="space-y-2">
      <div className="text-sm font-medium text-slate-700">Signature</div>
      <p className="text-xs text-slate-500">Draw your signature below using your finger or mouse</p>
      <div className="border-2 border-dashed border-slate-300 rounded-lg p-1 bg-white">
        <canvas
          ref={canvasRef}
          width={400}
          height={150}
          className="w-full h-[120px] sm:h-[150px] cursor-crosshair touch-none"
          onMouseDown={startDrawing}
          onMouseMove={draw}
          onMouseUp={stopDrawing}
          onMouseLeave={stopDrawing}
          onTouchStart={startDrawing}
          onTouchMove={draw}
          onTouchEnd={stopDrawing}
          data-testid="canvas-signature"
        />
      </div>
      <div className="flex justify-between items-center">
        <span className="text-xs text-slate-500">Sign above with your mouse or finger</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={clearSignature}
          className="text-slate-500 hover:text-slate-700"
          data-testid="button-clear-signature"
        >
          Clear
        </Button>
      </div>
    </div>
  );
}

function QuoteAlreadyAccepted({ quote, lineItems }: { quote: CrmQuote; lineItems: CrmQuoteLineItem[] }) {
  const depositAmount = quote.depositAmount ? parseFloat(quote.depositAmount.toString()) : 0;
  
  // For multi-option quotes, calculate the selected option's total instead of overall quote total
  let total = quote.total ? parseFloat(quote.total.toString()) : 0;
  
  if (quote.quoteMode === "options" && quote.selectedOption && lineItems.length > 0) {
    // Selected option's lines PLUS untagged shared lines (charged with
    // every option — the deposit math includes them).
    const selectedOptionItems = lineItems.filter(item => item.optionTag === quote.selectedOption || !item.optionTag);
    if (selectedOptionItems.length > 0) {
      total = selectedOptionItems.reduce((sum, item) => sum + parseFloat(item.lineTotal || "0"), 0);
    }
  }
  
  const remainingBalance = !isNaN(total) && !isNaN(depositAmount) ? total - depositAmount : 0;
  const hasDeposit = !isNaN(depositAmount) && depositAmount > 0 && quote.depositPaidAt;
  
  return (
    <div className="min-h-screen bg-slate-50 py-8 px-4">
      <div className="max-w-2xl mx-auto">
        <div className="text-center mb-8">
          <BrandLogo />
        </div>

        <Card className="shadow-lg">
          <CardContent className="py-12 text-center">
            <div className="w-16 h-16 mx-auto mb-4 bg-green-100 rounded-full flex items-center justify-center">
              <CheckCircle2 className="h-10 w-10 text-green-600" />
            </div>
            <h2 className="text-2xl font-bold text-slate-900 mb-2">Quote Approved!</h2>
            
            {quote.title && (
              <p className="text-lg font-medium text-slate-700 mb-2">{quote.title}</p>
            )}
            {quote.selectedOption && (
              <p className="text-slate-600 mb-2">Selected Option: <strong>{quote.selectedOption}</strong></p>
            )}
            
            <p className="text-slate-600 mb-4">
              Quote #{quote.quoteNumber} was approved on {formatDate(quote.acceptedAt)}
              {quote.signerName && ` by ${quote.signerName}`}.
            </p>
            
            {hasDeposit && (
              <div className="bg-green-50 border border-green-200 rounded-lg p-4 mb-4 text-left">
                <h3 className="font-semibold text-green-800 mb-2">Payment Received</h3>
                <div className="space-y-1 text-sm text-green-700">
                  <p>Deposit Paid: <strong>{formatCurrency(depositAmount)}</strong></p>
                  {(() => {
                    const charged = parseFloat(((quote as any).depositChargedAmount ?? "0") as string);
                    const fee = charged > depositAmount ? charged - depositAmount : 0;
                    return fee > 0.009 ? (
                      <p data-testid="text-deposit-fee">
                        Card processing fee: <strong>{formatCurrency(fee)}</strong>
                        <span className="text-xs block text-green-600">Total charged: {formatCurrency(charged)} — the fee is not credited toward the job total.</span>
                      </p>
                    ) : null;
                  })()}
                  <p>Payment Date: {formatDate(quote.depositPaidAt)}</p>
                  {remainingBalance > 0 && (
                    <p className="pt-2 border-t border-green-200 mt-2">
                      {/* Proposal Builder jobs are billed in stages on one invoice: the
                          rest is asked for by the office as the job moves along. */}
                      {(quote.quoteType || "").toLowerCase() === "proposal" ? "Remaining Balance" : "Remaining Balance Due"}:{" "}
                      <strong>{formatCurrency(remainingBalance)}</strong>
                      <span className="text-xs block text-green-600">
                        {(quote.quoteType || "").toLowerCase() === "proposal"
                          ? "(Not due yet. We'll let you know when the next payment is due.)"
                          : "(Due upon completion of work)"}
                      </span>
                    </p>
                  )}
                </div>
              </div>
            )}
            
            <p className="text-sm text-slate-500">
              If you have questions about your quote, please contact us at (706) 826-0644.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function QuoteSuccess({ quote }: { quote: CrmQuote }) {
  return (
    <div className="min-h-screen bg-slate-50 py-8 px-4">
      <div className="max-w-2xl mx-auto">
        <div className="text-center mb-8">
          <BrandLogo />
        </div>

        <Card className="shadow-lg">
          <CardContent className="py-12 text-center">
            <div className="w-16 h-16 mx-auto mb-4 bg-green-100 rounded-full flex items-center justify-center">
              <CheckCircle2 className="h-10 w-10 text-green-600" />
            </div>
            <h2 className="text-2xl font-bold text-slate-900 mb-2">Quote Accepted!</h2>
            <p className="text-slate-600 mb-4">
              Thank you for accepting quote #{quote.quoteNumber}. We'll be in touch shortly to schedule your service.
            </p>
            <p className="text-sm text-slate-500">
              If you have any questions, please contact us at (706) 826-0644.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

export default function PublicQuoteView() {
  const { token } = useParams<{ token: string }>();
  const { toast } = useToast();
  const [signatureData, setSignatureData] = useState("");
  const [printedName, setPrintedName] = useState("");
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [isAccepted, setIsAccepted] = useState(false);
  // What the customer has tapped on this visit. Once they sign and continue
  // to checkout the server holds that choice (see `selectedOption` below).
  const [pickedOption, setPickedOption] = useState<string | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("card");

  const { data, isLoading, error, refetch } = useQuery<PublicQuoteData>({
    queryKey: ["/api/public/quotes", token],
    queryFn: async () => {
      const response = await fetch(`/api/public/quotes/${token}`);
      if (!response.ok) {
        const err = await response.json();
        throw new Error(err.message || "Failed to load quote");
      }
      return response.json();
    },
    enabled: !!token,
    retry: false,
  });

  const signMutation = useMutation({
    mutationFn: async (payload: { signatureImage: string; signerName: string; selectedOption?: string }) => {
      const response = await fetch(`/api/public/quotes/${token}/sign`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const err = await response.json();
        throw new Error(err.message || "Failed to sign quote");
      }
      return response.json();
    },
    onSuccess: () => {
      setIsAccepted(true);
    },
    onError: (err: Error) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: err.message,
      });
    },
  });

  // Fetch financing link for install quotes
  const { data: financingData } = useQuery<{ financingLink: string; isDefault: boolean }>({
    queryKey: ["/api/public/financing-link"],
    queryFn: async () => {
      const response = await fetch("/api/public/financing-link");
      if (!response.ok) return { financingLink: "", isDefault: true };
      return response.json();
    },
    enabled: true,
  });

  // Quote types that should show the 50% deposit payment link
  const quote = data?.quote;
  // Check if this is an install/proposal quote that should show deposit option
  // Handle both database format (custom_install) and display format (Custom Install)
  const quoteTypeNormalized = quote?.quoteType?.toLowerCase().replace(/\s+/g, '_') || "";
  const isInstallQuote = ["custom_install", "proposal", "custom_service"].includes(quoteTypeNormalized);

  // Signed and sent to checkout: the server holds that choice and signature
  // until the deposit is paid or the office resets it. The page then shows
  // only that choice and a way on to payment, never the picker again.
  const selectionLocked = !!(quote as any)?.selectionLocked;
  const selectedOption = selectionLocked ? quote?.selectedOption || null : pickedOption;
  const lockedOn = selectionLocked ? formatDate((quote as any)?.selectionLockedAt) : "";

  // Deposit payment state comes from the server (client/src/lib/payments.ts):
  // paid, bank transfer processing, checkout open, or payable. The page never
  // infers it from the web address, and it shows Pay only while the server
  // says a checkout may be started or resumed.
  const pay = usePayment(token && isInstallQuote ? payEndpoints.quote(token) : null, {
    enabled: !!token && isInstallQuote,
    selectedOption,
    // Paid: the quote is now accepted, so reload it into the accepted view.
    onSettled: () => void refetch(),
  });
  const depositSettled =
    pay.state === "paid" || pay.state === "processing" || pay.state === "confirming" || pay.returning;

  // Back from the secure checkout with the Back button: the browser restores
  // this page as it was before leaving, so reload the quote to show the
  // choice as held.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) void refetch();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [refetch]);
  // A checkout is open but this copy of the quote predates it (another tab).
  useEffect(() => {
    if (pay.state === "checkout_open" && !selectionLocked) void refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pay.state]);

  // Handle deposit payment button click - open (or resume) the single-use checkout
  const handlePayDeposit = async (method: PaymentMethod = paymentMethod) => {
    if (!quote?.id) return;
    // Resuming a checkout that is already open, or paying for a choice that
    // is already signed for: the signature from the first try is on file, so
    // the pad may be empty after a reload.
    const resuming = pay.state === "checkout_open" || selectionLocked;
    if (!resuming) {
      if (!signatureData) {
        toast({ variant: "destructive", title: "Signature Required", description: "Please provide your signature before making payment." });
        return;
      }
      if (!printedName.trim()) {
        toast({ variant: "destructive", title: "Name Required", description: "Please enter your printed name before making payment." });
        return;
      }
    }
    const reply = await pay.startCheckout(method, {
      ...(signatureData && printedName.trim() ? { signatureImage: signatureData, signerName: printedName.trim() } : {}),
    });
    // Another tab already signed for a different option: show what is held.
    if (reply?.code === "selection_locked") void refetch();
  };

  const handleSubmit = () => {
    if (!signatureData) {
      toast({ variant: "destructive", title: "Signature Required", description: "Please provide your signature." });
      return;
    }
    if (!printedName.trim()) {
      toast({ variant: "destructive", title: "Name Required", description: "Please enter your printed name." });
      return;
    }
    if (!agreedToTerms) {
      toast({ variant: "destructive", title: "Terms Required", description: "Please agree to the terms and conditions." });
      return;
    }
    if (data?.quote?.quoteMode === "options" && !selectedOption) {
      toast({ variant: "destructive", title: "Selection Required", description: "Please select one of the available options above." });
      return;
    }

    signMutation.mutate({ 
      signatureImage: signatureData, 
      signerName: printedName.trim(),
      ...(selectedOption ? { selectedOption } : {}),
    });
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-50 py-8 px-4">
        <div className="max-w-3xl mx-auto space-y-6">
          <Skeleton className="h-20 w-40 mx-auto" />
          <Skeleton className="h-[600px]" />
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="min-h-screen bg-slate-50 py-8 px-4">
        <div className="max-w-2xl mx-auto">
          <div className="text-center mb-8">
            <BrandLogo />
          </div>

          <Card className="shadow-lg">
            <CardContent className="py-12 text-center">
              <div className="w-16 h-16 mx-auto mb-4 bg-red-100 rounded-full flex items-center justify-center">
                <AlertCircle className="h-10 w-10 text-red-600" />
              </div>
              <h2 className="text-2xl font-bold text-slate-900 mb-2">Quote Not Found</h2>
              <p className="text-slate-600">
                {error?.message || "This quote link is invalid or has expired."}
              </p>
              <p className="text-sm text-slate-500 mt-4">
                Please contact us at (706) 826-0644 for assistance.
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  // quote is already defined above for the useEffect, just get lineItems
  const { lineItems } = data;
  // Use the quote variable defined above (now guaranteed to exist since we passed the !data check)
  const quoteData = quote!;
  
  // Get deposit percentage from API response (default to 50 if not provided)
  const depositPercentage = (quoteData as any).depositPercentage ?? 50;

  // The amount the surcharge/deposit is based on: the selected option's total for
  // multi-option quotes, otherwise the whole quote total.
  const effectiveTotal = (() => {
    if (quoteData.quoteMode === "options" && selectedOption) {
      // Selected option + untagged shared lines — mirrors the server's
      // deposit math exactly.
      const items = lineItems.filter((i) => i.optionTag === selectedOption || !i.optionTag);
      if (items.length) return items.reduce((s, i) => s + parseFloat(i.lineTotal?.toString() || "0"), 0);
    }
    return parseFloat(quoteData.total?.toString() || "0");
  })();
  const surchargedTotal = effectiveTotal + surchargeFor(paymentMethod, effectiveTotal);
  const payOption = pay.status?.options.find((o) => o.method === paymentMethod);
  const depositDue = payOption ? payOption.amountCents / 100 : Math.max(0.5, (surchargedTotal * depositPercentage) / 100);
  // What the deposit is before the fee, and the fee on the deposit itself
  // (not on the whole job): the two rows the customer adds up to "due now".
  const depositBase = payOption ? payOption.baseCents / 100 : (effectiveTotal * depositPercentage) / 100;
  const depositFeeFor = (m: PaymentMethod) => {
    const option = pay.status?.options.find((o) => o.method === m);
    return option ? option.surchargeCents / 100 : surchargeFor(m, (effectiveTotal * depositPercentage) / 100);
  };
  const achOffered = !pay.status || pay.status.options.some((o) => o.method === "ach");

  if (quoteData.status === "accepted") {
    return <QuoteAlreadyAccepted quote={quoteData} lineItems={lineItems} />;
  }

  if (isAccepted) {
    return <QuoteSuccess quote={quoteData} />;
  }

  return (
    <div className="min-h-screen bg-slate-50 py-4 sm:py-8 px-3 sm:px-4">
      <div className="max-w-3xl mx-auto">
        {isInstallQuote && (depositSettled || pay.state === "checkout_open") && (
          <PaymentStatusPanel
            pay={pay}
            className="mb-4"
            renderPayButtons={({ status, opening, disabled }) => (
              <Button
                onClick={() => handlePayDeposit(status.attempt?.method || paymentMethod)}
                disabled={disabled}
                className="w-full bg-green-600 py-4 text-base font-semibold text-white hover:bg-green-700 sm:text-lg"
                data-testid="button-continue-checkout"
              >
                {opening ? (
                  <>
                    <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                    Opening secure checkout…
                  </>
                ) : (
                  <>Continue to secure checkout{status.attempt ? ` · ${centsToMoney(status.attempt.amountCents)}` : ""}</>
                )}
              </Button>
            )}
          />
        )}
        <div className="text-center mb-8">
          <BrandLogo />
        </div>

        <Card className="mb-6 overflow-hidden rounded-[4px] border border-slate-300/70 bg-white shadow-sm">
          {/* Maroon accent bar — same industrial language as the quote email */}
          <div className="h-1 w-full" style={{ backgroundColor: BRAND_COLOR }} />
          <CardHeader className="border-b border-slate-200 bg-white">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileText className="h-5 w-5" style={{ color: BRAND_COLOR }} />
                <CardTitle className="text-lg font-bold tracking-tight text-slate-900 sm:text-xl">Quote #{quoteData.quoteNumber}</CardTitle>
              </div>
              <span className="text-sm text-slate-500">{formatDate(quoteData.createdAt)}</span>
            </div>
          </CardHeader>
          <CardContent className="space-y-6 bg-white py-6">
            <div className="rounded-[4px] border border-slate-300/70 bg-slate-50 p-4">
              <h3 className="mb-1 text-[10px] font-bold uppercase tracking-[0.14em] text-slate-400">Prepared for</h3>
              <p className="font-semibold text-slate-900" data-testid="text-customer-name">{quoteData.customerName}</p>
              {quoteData.serviceAddress && (
                <p className="text-slate-600 text-sm" data-testid="text-service-address">
                  {(quoteData as any).billingAddress && (quoteData as any).billingAddress !== quoteData.serviceAddress ? "Service address: " : ""}
                  {quoteData.serviceAddress}
                </p>
              )}
              {(quoteData as any).billingAddress && (quoteData as any).billingAddress !== quoteData.serviceAddress && (
                <p className="text-slate-600 text-sm" data-testid="text-billing-address">Bill to: {(quoteData as any).billingAddress}</p>
              )}
            </div>

            {/* Description / contract template content */}
            {quoteData.description && (
              <div
                className="contract-description border-t pt-4"
                dangerouslySetInnerHTML={{ __html: sanitizeHtml(quoteData.description) }}
              />
            )}

            {/* Option-based quotes: show intro explaining this is a multi-option proposal */}
            {quoteData.quoteMode === "options" ? (
              <>
                {selectionLocked ? (
                  <div data-testid="notice-option-locked">
                    <h3 className="text-base sm:text-lg font-semibold text-slate-900 mb-2">Your choice</h3>
                    <p className="text-sm sm:text-base text-slate-600">
                      You chose <strong className="font-semibold text-slate-900">{selectedOption}</strong> and signed
                      {lockedOn ? ` on ${lockedOn}` : ""}. To change your choice, call us at {OFFICE_PHONE}.
                    </p>
                  </div>
                ) : (
                  <div>
                    <h3 className="text-base sm:text-lg font-semibold text-slate-900 mb-2">Your Home Comfort Options</h3>
                    <p className="text-sm sm:text-base text-slate-600">
                      This proposal includes multiple HVAC options for you to choose from.
                      Each option is a complete package—please tap to select ONE option.
                    </p>
                  </div>
                )}

                <div className="space-y-3 sm:space-y-4">
                  {groupLineItemsByOption(lineItems)
                    // A held choice shows by itself: the other options can no longer be picked.
                    .filter((option) => !selectionLocked || option.tag === selectedOption)
                    .map((option) => {
                    const isSelected = selectedOption === option.tag;
                    const whatsIncluded = getWhatsIncludedForOption(
                      option.tag, 
                      quoteData.aiGeneratedQuote?.whats_included as WhatsIncludedItem[] | undefined
                    );
                    return (
                      <div 
                        key={option.tag} 
                        onClick={selectionLocked ? undefined : () => setPickedOption(option.tag)}
                        className={`border-2 rounded-[4px] overflow-hidden transition-all ${selectionLocked ? "" : "cursor-pointer"} ${
                          isSelected
                            ? "border-[#711419] ring-2 ring-[#711419]/20 shadow-md"
                            : "border-slate-300/70 hover:border-slate-400"
                        }`}
                        data-testid={`option-card-${option.tag.toLowerCase().replace(/\s+/g, "-")}`}
                      >
                        <div className={`px-3 sm:px-4 py-4 flex justify-between items-center ${isSelected ? "bg-[#711419]/10" : "bg-slate-100"}`}>
                          <div className="flex items-center gap-2 sm:gap-3">
                            <div className={`w-6 h-6 sm:w-5 sm:h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${
                              isSelected ? "border-[#711419] bg-[#711419]" : "border-slate-400"
                            }`}>
                              {isSelected && <div className="w-2.5 h-2.5 sm:w-2 sm:h-2 rounded-full bg-white" />}
                            </div>
                            <span className="font-semibold text-slate-900 text-base sm:text-lg">{option.tag}</span>
                          </div>
                          <div className="text-right">
                            {option.discountTotal > 0 && (
                              <div className="text-sm text-slate-400 line-through" data-testid={`option-was-${option.tag.toLowerCase().replace(/\s+/g, "-")}`}>
                                {formatCurrency(option.subtotal)}
                              </div>
                            )}
                            <div className="text-lg sm:text-xl font-bold" style={{ color: BRAND_COLOR }}>{formatCurrency(option.total)}</div>
                            {option.discountTotal > 0 && (
                              <div className="text-xs font-semibold text-emerald-700" data-testid={`option-savings-${option.tag.toLowerCase().replace(/\s+/g, "-")}`}>
                                You save {formatCurrency(option.discountTotal)}
                              </div>
                            )}
                            {monthlyFinancing(option.total) > 0 && (
                              <div className="text-xs font-medium text-slate-500" data-testid={`option-monthly-${option.tag.toLowerCase().replace(/\s+/g, "-")}`}>
                                or ~${monthlyFinancing(option.total).toLocaleString()}/mo with financing
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="p-3 sm:p-4">
                          {/* Show AI-generated category title if available */}
                          {whatsIncluded.categoryTitle && (
                            <div className="mb-3 pb-2 border-b border-slate-200">
                              <p className="font-semibold text-slate-800 text-sm sm:text-base">{whatsIncluded.categoryTitle}</p>
                            </div>
                          )}
                          
                          {option.items.map((item) => {
                            // Discount lines: their own labeled row — visible even
                            // when the AI category title hides item descriptions,
                            // shown as savings rather than a quantity × price line.
                            if (isDiscountLineItem(item)) {
                              return (
                                <div key={item.id} className="py-2 border-b border-slate-100 last:border-0" data-testid={`option-discount-line-${item.id}`}>
                                  <div className="flex justify-between items-center gap-2 text-sm">
                                    <span className="flex items-center gap-1.5 font-medium text-emerald-700">
                                      <Tag className="h-3.5 w-3.5 shrink-0" />
                                      {item.description}
                                    </span>
                                    <span className="font-semibold text-emerald-700 tabular-nums">
                                      {formatCurrency(item.lineTotal || "0")}
                                    </span>
                                  </div>
                                </div>
                              );
                            }
                            const equipmentImages = parseEquipmentImages(item.imageUrl);
                            return (
                              <div key={item.id} className="py-2 border-b border-slate-100 last:border-0">
                                <div className="flex flex-col sm:flex-row gap-2 sm:gap-3">
                                  {equipmentImages ? (
                                    <div className="flex-shrink-0">
                                      <EquipmentImageGrid images={equipmentImages} />
                                    </div>
                                  ) : item.imageUrl ? (
                                    <div className="flex-shrink-0">
                                      <img 
                                        src={item.imageUrl} 
                                        alt={item.description}
                                        className="w-16 h-16 sm:w-20 sm:h-20 object-cover rounded-lg border border-slate-200"
                                        onError={(e) => { e.currentTarget.style.display = 'none'; }}
                                      />
                                    </div>
                                  ) : null}
                                  <div className="flex-1 min-w-0">
                                    {/* Only show line item description if no AI category title */}
                                    {!whatsIncluded.categoryTitle && (
                                      <QuoteLineDescription text={item.description} titleClassName="font-medium text-slate-800 text-sm sm:text-base" />
                                    )}
                                    {item.partNumber && (
                                      <div className="text-xs text-slate-500">Part #: {item.partNumber}</div>
                                    )}
                                    <div className="flex justify-between items-center mt-1 text-sm text-slate-600">
                                      <span>Qty: {parseFloat(item.quantity || "1")}</span>
                                      <span className="font-medium text-slate-800">{formatCurrency(item.lineTotal)}</span>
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
                                {whatsIncluded.items.map((item, idx) => (
                                  <li key={idx} className="flex items-start gap-2 text-sm text-slate-600">
                                    <span className="text-[#711419] mt-0.5">•</span>
                                    <span>{item}</span>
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

                {selectionLocked ? null : selectedOption ? (
                  <div className="bg-green-50 border border-green-200 rounded-lg p-4 text-center">
                    <p className="text-green-800 font-medium">
                      You have selected: <strong>{selectedOption}</strong>
                    </p>
                  </div>
                ) : (
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-center">
                    <p className="text-amber-800 font-medium">
                      Please select one option above. Contact us at (706) 826-0644 to discuss which option is right for you.
                    </p>
                  </div>
                )}
              </>
            ) : (
              <>
                {quoteData.title && (
                  <h3 className="text-lg font-semibold text-slate-900">{quoteData.title}</h3>
                )}

                <div>
                  <h3 className="font-semibold text-slate-700 mb-3">Quote Details</h3>
                  <div className="border rounded-lg overflow-hidden">
                    <table className="w-full">
                      <thead className="bg-slate-100">
                        <tr>
                          <th className="text-left px-4 py-3 text-sm font-semibold text-slate-700">Description</th>
                          <th className="text-center px-4 py-3 text-sm font-semibold text-slate-700 w-20">Qty</th>
                          <th className="text-right px-4 py-3 text-sm font-semibold text-slate-700 w-28">Price</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(() => {
                          // Filter out labor/internal line items from client view
                          const clientVisibleItems = lineItems.filter(item => 
                            item.lineType !== "labor" && item.lineType !== "other"
                          );
                          // For single line item quotes, display the sell price (quoteData.total) instead of actual cost
                          const isSingleItem = clientVisibleItems.length === 1;
                          
                          return clientVisibleItems.length > 0 ? (
                          clientVisibleItems.map((item, idx) => {
                            const equipmentImages = parseEquipmentImages(item.imageUrl);
                            // Use quoteData.total for single item quotes to show sell price
                            const displayPrice = isSingleItem ? quoteData.total : item.lineTotal;
                            return (
                              <tr key={item.id} className={idx % 2 === 1 ? "bg-slate-50" : ""}>
                                <td className="px-4 py-3">
                                  <div className="flex items-start gap-3">
                                    {equipmentImages && (
                                      <div className="flex-shrink-0">
                                        <EquipmentImageGrid images={equipmentImages} />
                                      </div>
                                    )}
                                    <div className="flex-1 min-w-0">
                                      <QuoteLineDescription text={item.description} titleClassName="font-medium text-slate-900" />
                                      {item.partNumber && (
                                        <div className="text-xs text-slate-500">Part #: {item.partNumber}</div>
                                      )}
                                    </div>
                                  </div>
                                </td>
                                <td className="text-center px-4 py-3 text-slate-600">{parseFloat(item.quantity || "1")}</td>
                                <td className="text-right px-4 py-3 font-medium text-slate-900">{formatCurrency(displayPrice)}</td>
                              </tr>
                            );
                          })
                        ) : (
                          <tr>
                            <td colSpan={3} className="px-4 py-6 text-center text-slate-500 italic">
                              No items listed
                            </td>
                          </tr>
                        );
                        })()}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="rounded-[4px] border border-slate-300/70 bg-slate-50 p-4 space-y-2">
                  <div className="flex justify-between text-xl font-bold" style={{ color: BRAND_COLOR }}>
                    <span>Total</span>
                    <span data-testid="text-quote-total">{formatCurrency(quoteData.total)}</span>
                  </div>
                  {isInstallQuote && monthlyFinancing(quoteData.total) > 0 && (
                    <div className="border-t border-slate-200 pt-2">
                      <div className="flex justify-between items-baseline text-sm font-medium text-slate-600">
                        <span>Or with approved financing</span>
                        <span data-testid="text-quote-monthly">~${monthlyFinancing(quoteData.total).toLocaleString()}/mo</span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-400">
                        Estimate only — your exact payment depends on the plan and credit approval.
                      </p>
                    </div>
                  )}
                  {isInstallQuote && effectiveTotal > 0 && (
                    <div className="border-t border-slate-200 pt-2 mt-1 text-sm">
                      <p className="mb-1.5 font-semibold text-slate-600">Online payment convenience fee</p>
                      <div className="flex justify-between text-slate-600">
                        <span className="flex items-center gap-1.5"><CreditCard className="h-3.5 w-3.5" /> Card, Apple Pay &amp; Google Pay ({surchargeLabel("card")})</span>
                        <span className="font-medium">+{formatCurrency(surchargeFor("card", effectiveTotal))}</span>
                      </div>
                      {achOffered && (
                      <div className="flex justify-between text-slate-600 mt-1">
                        <span className="flex items-center gap-1.5"><Landmark className="h-3.5 w-3.5" /> Bank transfer / ACH ({surchargeLabel("ach")})</span>
                        <span className="font-medium">+{formatCurrency(surchargeFor("ach", effectiveTotal))}</span>
                      </div>
                      )}
                      <p className="mt-1.5 text-[11px] text-slate-500">Paying online is an optional convenience; a small fee for your chosen method is added at checkout. Prefer no fee? You can pay by check or in person — just contact us.</p>
                    </div>
                  )}
                </div>
              </>
            )}

            {quoteData.validUntil && (
              <p className="text-sm text-slate-500 text-center">
                This quote is valid until {formatDate(quoteData.validUntil)}.
              </p>
            )}
          </CardContent>
        </Card>

        {/* Only show Terms & Conditions for install quotes (proposal and custom_install) */}
        {quoteData.quoteType !== "quick" && quoteData.quoteType !== "custom_service" && (
          <Card className="mb-6 rounded-[4px] border border-slate-300/70 shadow-sm">
            <CardHeader>
              <CardTitle className="text-lg">Terms & Conditions</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm text-slate-600">
              <p>1. All work will be performed by licensed and insured technicians.</p>
              <p>2. Payment is due upon completion of work unless otherwise agreed.</p>
              <p>3. A {depositPercentage}% deposit may be required for equipment orders.</p>
              <p>4. Warranty terms vary by equipment and are provided separately.</p>
              <p>5. Additional charges may apply for unforeseen conditions discovered during work.</p>
              <p>6. Customer is responsible for providing reasonable access to work areas.</p>
              <p>7. This quote is valid for 30 days from the date issued unless otherwise specified.</p>
            </CardContent>
          </Card>
        )}

        <Card className="overflow-hidden rounded-[4px] border border-slate-300/70 shadow-sm">
          <CardHeader style={{ backgroundColor: BRAND_COLOR }}>
            <CardTitle className="text-lg text-white">{selectionLocked ? "Signed. One step left" : "Accept & Sign"}</CardTitle>
          </CardHeader>
          <CardContent className="py-6 space-y-6">
            {selectionLocked ? (
              // Signed and sent to checkout: nothing to pick or sign again.
              <div
                className="flex items-start gap-3 rounded-[4px] border border-slate-300/70 bg-slate-50 p-4"
                data-testid="notice-selection-locked"
              >
                <Lock className="mt-0.5 h-5 w-5 shrink-0 text-slate-500" aria-hidden />
                <div className="min-w-0">
                  <p className="font-semibold text-slate-900">
                    {selectedOption ? `You chose ${selectedOption} and signed.` : "You signed this quote."}
                  </p>
                  <p className="mt-1 text-sm text-slate-600">
                    {(quoteData as any).signerName ? `Signed by ${(quoteData as any).signerName}` : "Signed"}
                    {lockedOn ? ` on ${lockedOn}` : ""}. Your choice is held, so the only step left is the {depositPercentage}% deposit.
                  </p>
                  <p className="mt-1 text-sm text-slate-600">Need to change something? Call us at {OFFICE_PHONE}.</p>
                </div>
              </div>
            ) : (
              <>
            <SignaturePad onSignatureChange={setSignatureData} />

            <div className="space-y-2">
              <label className="text-sm font-medium text-slate-700">Printed Name</label>
              <Input
                value={printedName}
                onChange={(e) => setPrintedName(e.target.value)}
                placeholder="Enter your full name"
                className="w-full sm:max-w-sm text-base"
                data-testid="input-printed-name"
              />
            </div>

            <div className="flex items-start gap-3 p-3 bg-slate-50 rounded-lg">
              <Checkbox
                id="terms"
                checked={agreedToTerms}
                onCheckedChange={(checked) => setAgreedToTerms(checked === true)}
                className="mt-0.5 h-5 w-5"
                data-testid="checkbox-agree-terms"
              />
              <label htmlFor="terms" className="text-sm text-slate-600 cursor-pointer leading-relaxed">
                {quoteData.quoteType === "quick" || quoteData.quoteType === "custom_service"
                  ? `By signing this document, I authorize ${BRAND_NAME} to perform the work described in this quote.`
                  : `I have read and agree to the terms and conditions above. By signing this document, I authorize ${BRAND_NAME} to perform the work described in this quote.`
                }
              </label>
            </div>
              </>
            )}

            {/* Deposit Payment Section for Install Quotes - REQUIRED before accepting */}
            {isInstallQuote && (agreedToTerms || selectionLocked) && !depositSettled && (
              <div className="border-t border-slate-200 pt-4 space-y-4">
                {pay.state === "off" ? (
                  <div
                    className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-center"
                    data-testid="notice-online-payments-off"
                  >
                    <h4 className="font-semibold text-amber-800 mb-2">{depositPercentage}% Deposit Required</h4>
                    <p className="text-sm text-amber-700">
                      A {depositPercentage}% deposit is required to accept this quote. {ONLINE_PAYMENTS_OFF_MESSAGE}
                    </p>
                  </div>
                ) : (
                <PaymentStatusPanel
                  pay={pay}
                  // The top of the page already says a checkout is open.
                  quietWhenOpen
                  renderPayButtons={({ status, opening, disabled }) => (
                    <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-center">
                      <div className="flex items-center justify-center gap-2 mb-2">
                        <CreditCard className="h-5 w-5 text-amber-700" />
                        <h4 className="font-semibold text-amber-800">{depositPercentage}% Deposit Required</h4>
                      </div>
                      <p className="text-sm text-amber-700 mb-3">
                        A {depositPercentage}% deposit is required before accepting this quote.
                      </p>

                      {/* Choose payment method — convenience fee and deposit update live */}
                      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-800">Choose payment method</p>
                      <div className={`mb-3 grid grid-cols-1 gap-2 ${achOffered ? "sm:grid-cols-2" : ""}`}>
                        {([
                          { m: "card" as PaymentMethod, icon: CreditCard, label: "Card · Apple Pay · Google Pay" },
                          ...(achOffered ? [{ m: "ach" as PaymentMethod, icon: Landmark, label: "Bank transfer (ACH)" }] : []),
                        ]).map(({ m, icon: Icon, label }) => {
                          const active = paymentMethod === m;
                          const fee = depositFeeFor(m);
                          return (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setPaymentMethod(m)}
                              disabled={opening}
                              className={`rounded-lg border-2 p-3 text-left transition-colors ${active ? "border-green-600 bg-white" : "border-amber-200 bg-white/60 hover:border-amber-300"}`}
                              data-testid={`payment-method-${m}`}
                            >
                              <span className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                                <Icon className="h-4 w-4" /> {label}
                                {active && <CheckCircle2 className="ml-auto h-4 w-4 text-green-600" />}
                              </span>
                              <span className="mt-0.5 block text-xs text-slate-500">
                                +{formatCurrency(fee)} convenience fee ({surchargeLabel(m)})
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="mb-3 rounded-lg bg-white/70 p-3 text-sm">
                        <div className="flex justify-between gap-3 text-slate-600"><span>Selected total</span><span className="tabular-nums">{formatCurrency(effectiveTotal)}</span></div>
                        <div className="flex justify-between gap-3 text-slate-600"><span>{depositPercentage}% deposit</span><span className="tabular-nums" data-testid="text-deposit-base">{formatCurrency(depositBase)}</span></div>
                        <div className="flex justify-between gap-3 text-slate-600"><span>Online convenience fee ({surchargeLabel(paymentMethod)})</span><span className="tabular-nums" data-testid="text-deposit-fee-due">+{formatCurrency(Math.max(0, depositDue - depositBase))}</span></div>
                        <div className="mt-1 flex justify-between gap-3 border-t border-slate-200 pt-1 font-semibold text-slate-800"><span>Due now</span><span className="tabular-nums" data-testid="text-deposit-due">{formatCurrency(depositDue)}</span></div>
                      </div>
                      <Button
                        onClick={() => handlePayDeposit()}
                        disabled={disabled || (quoteData.quoteMode === "options" && !selectedOption)}
                        className="w-full sm:w-auto bg-green-600 hover:bg-green-700 text-white px-8 py-3 text-lg font-semibold disabled:bg-slate-300"
                        data-testid="button-pay-deposit"
                      >
                        {opening ? (
                          <>
                            <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                            Opening secure checkout…
                          </>
                        ) : (
                          <>
                            {paymentMethod === "ach" ? <Landmark className="mr-2 h-5 w-5" /> : <CreditCard className="mr-2 h-5 w-5" />}
                            {status.state === "checkout_open" ? "Continue to checkout" : "Pay"} {formatCurrency(depositDue)} Deposit{status.state === "checkout_open" ? "" : " Now"}
                          </>
                        )}
                      </Button>
                      <p className="text-xs text-amber-600 mt-2">
                        {paymentMethod === "ach" ? "Pay directly from your bank account" : "Secure payment powered by Stripe"} · {depositPercentage}% deposit · You can only be charged once
                      </p>
                    </div>
                  )}
                />
                )}

                {financingData?.financingLink && (pay.state === "payable" || pay.state === "checkout_open" || pay.state === "off") && (
                  <div className="text-center">
                    <div className="flex items-center gap-3 my-4">
                      <div className="flex-1 h-px bg-amber-300" />
                      <span className="text-sm font-medium text-amber-700">OR</span>
                      <div className="flex-1 h-px bg-amber-300" />
                    </div>
                    <Button
                      onClick={() => window.open(financingData.financingLink, '_blank')}
                      variant="outline"
                      className="w-full sm:w-auto border-blue-500 text-blue-700 hover:bg-blue-50 px-8 py-3 text-lg font-semibold"
                      data-testid="button-apply-financing"
                    >
                      <ExternalLink className="mr-2 h-5 w-5" />
                      Apply for Financing
                    </Button>
                    <p className="text-xs text-blue-600 mt-2">Low monthly payments available</p>
                  </div>
                )}
              </div>
            )}

            {/* Accept Quote button - shown for non-install quotes only (install quotes auto-accept on deposit payment) */}
            {agreedToTerms && !isInstallQuote && (
              <>
                <Button
                  onClick={handleSubmit}
                  disabled={signMutation.isPending || !signatureData || !printedName.trim() || (quoteData.quoteMode === "options" && !selectedOption)}
                  className="w-full py-6 text-lg font-semibold"
                  style={{ backgroundColor: BRAND_COLOR }}
                  data-testid="button-accept-quote"
                >
                  {signMutation.isPending ? (
                    <>
                      <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                      Processing...
                    </>
                  ) : (
                    "Accept Quote"
                  )}
                </Button>

                <p className="text-xs text-center text-slate-500">
                  By clicking "Accept Quote", you are electronically signing this agreement.
                </p>
              </>
            )}
          </CardContent>
        </Card>

        <footer className="text-center mt-8 text-sm text-slate-500" data-testid="quote-footer">
          <p>{BRAND_NAME} • Professional HVAC Service Solutions</p>
          {/* The person who wrote this quote, so a reply reaches them directly. */}
          {(quoteData as any).contactEmail ? (
            <p>
              {(quoteData as any).contactName ? `Questions? Ask ${(quoteData as any).contactName}: ` : "Questions? "}
              <a
                href={`mailto:${(quoteData as any).contactEmail}`}
                className="font-medium text-slate-700 underline underline-offset-2 [overflow-wrap:anywhere]"
                data-testid="link-quote-contact-email"
              >
                {(quoteData as any).contactEmail}
              </a>{" "}
              • {OFFICE_PHONE}
            </p>
          ) : (
            <p>{OFFICE_PHONE} • quotes@ghvac.work</p>
          )}
        </footer>
      </div>
    </div>
  );
}
