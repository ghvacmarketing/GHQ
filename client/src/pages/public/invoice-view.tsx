// The invoice a customer opens from their email or text. Drawn in the same
// squared style as the quote page (client/src/pages/public/quote-view.tsx):
// maroon accent bar, hairline borders, small capital labels. Payment comes
// first, because paying is why the link was opened; the invoice is under it.

import type { ReactNode } from "react";
import { useParams } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { FileText, AlertCircle } from "lucide-react";
import { PaymentProgress, PaymentStatusPanel } from "@/components/payments/payment-status-panel";
import { payEndpoints, usePayment } from "@/lib/payments";
import { OFFICE_PHONE } from "@shared/online-payments";
import type { CrmInvoice, CrmInvoiceLineItem } from "@shared/schema";
import ghvacLogo from "@assets/ghvac-logo.png";

const BRAND_COLOR = "#711419";
const BRAND_NAME = "Giesbrecht HVAC";

// Shared with the quote page's look.
const PANEL = "rounded-[4px] border border-slate-300/70";
const LABEL = "mb-1 text-[10px] font-bold uppercase tracking-[0.14em] text-slate-500";

interface PublicInvoiceData {
  invoice: CrmInvoice & { customerName?: string; serviceAddress?: string; billingAddress?: string };
  lineItems: CrmInvoiceLineItem[];
}

function BrandLogo() {
  return (
    <div className="mb-4 flex justify-center py-3 sm:mb-8 sm:py-6">
      <img src={ghvacLogo} alt={BRAND_NAME} className="h-14 w-auto object-contain sm:h-24" />
    </div>
  );
}

function formatCurrency(value: string | number | null | undefined): string {
  const num = typeof value === "string" ? parseFloat(value) : (value ?? 0);
  if (isNaN(num)) return "$0.00";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(num);
}

function formatDate(dateString: string | Date | null | undefined): string {
  if (!dateString) return "N/A";
  const date = new Date(dateString);
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);
}

const statusConfig: Record<string, { label: string; className: string }> = {
  paid: { label: "Paid", className: "text-green-700" },
  sent: { label: "Payment due", className: "text-amber-700" },
  viewed: { label: "Payment due", className: "text-amber-700" },
  partial: { label: "Partially paid", className: "text-amber-700" },
  processing: { label: "Payment processing", className: "text-amber-700" },
  stageDue: { label: "Payment due", className: "text-amber-700" },
  stageUpToDate: { label: "Nothing due right now", className: "text-green-700" },
  draft: { label: "Draft", className: "text-slate-700" },
  void: { label: "Void", className: "text-red-700" },
};

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-slate-50 px-3 py-4 sm:px-4 sm:py-8">
      <div className="mx-auto max-w-3xl">{children}</div>
    </div>
  );
}

export default function PublicInvoiceView() {
  const { token } = useParams<{ token: string }>();
  const { data, isLoading, error, refetch } = useQuery<PublicInvoiceData>({
    queryKey: ["/api/public/invoices", token],
    queryFn: async () => {
      const response = await fetch(`/api/public/invoices/${token}`);
      if (!response.ok) {
        const err = await response.json();
        throw new Error(err.message || "Failed to load invoice");
      }
      return response.json();
    },
    enabled: !!token,
    retry: false,
  });

  const invoice = data?.invoice;
  const lineItems = data?.lineItems || [];

  // Payment state comes from the server, never from the web address: the
  // panel below shows Pay buttons only while paying is actually possible.
  const pay = usePayment(token ? payEndpoints.invoice(token) : null, {
    enabled: !!token,
    onSettled: () => void refetch(),
  });
  const payState = pay.state;
  // A job paid in stages: the schedule sits with the payment.
  const progress = pay.status?.progress || null;
  const statusInfo = invoice
    ? payState === "processing"
      ? statusConfig.processing
      : payState === "paid"
        ? statusConfig.paid
        : progress && invoice.status !== "void" && invoice.status !== "draft"
          ? progress.dueNowCents > 0
            ? statusConfig.stageDue
            : statusConfig.stageUpToDate
          : statusConfig[invoice.status] || statusConfig.sent
    : null;

  if (isLoading) {
    return (
      <Shell>
        <div className="space-y-6">
          <Skeleton className="mx-auto h-16 w-40 sm:h-24 sm:w-48" />
          <Skeleton className="h-48 w-full rounded-[4px]" />
          <Skeleton className="h-64 w-full rounded-[4px]" />
        </div>
      </Shell>
    );
  }

  if (error || !data || !invoice) {
    return (
      <Shell>
        <BrandLogo />
        <Card className={`${PANEL} shadow-sm`}>
          <CardContent className="py-12 text-center">
            <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-red-100">
              <AlertCircle className="h-10 w-10 text-red-600" />
            </div>
            <h2 className="mb-2 text-2xl font-bold text-slate-900">Invoice Not Found</h2>
            <p className="text-slate-600">{error?.message || "This invoice link is invalid or has expired."}</p>
            <p className="mt-4 text-sm text-slate-500">Please contact us at {OFFICE_PHONE} for assistance.</p>
          </CardContent>
        </Card>
      </Shell>
    );
  }

  // Settled or in flight always shows; otherwise only when there is
  // something to pay or to say (never an empty Payment card).
  const settledOrInFlight =
    payState === "paid" || payState === "processing" || payState === "confirming" || pay.returning || !!progress;
  const withheld = invoice.status === "draft" || invoice.status === "void";
  const showPayment =
    settledOrInFlight ||
    (!withheld && (pay.loading || !!pay.status?.refund || (!!payState && payState !== "unavailable")));
  const paymentTitle = pay.loading
    ? "Payment"
    : payState === "paid"
      ? "Paid in full"
      : payState === "processing"
        ? "Bank transfer processing"
        : payState === "confirming" || pay.returning
          ? "Confirming your payment"
          : progress
            ? progress.dueNowCents > 0
              ? "Payment due"
              : "Payments on this job"
            : payState === "payable" || payState === "checkout_open"
              ? "Pay this invoice"
              : "Payment";

  const amountPaid = parseFloat(invoice.amountPaid?.toString() || "0");
  const laborTotal = parseFloat(invoice.laborTotal?.toString() || "0");

  return (
    <Shell>
      <BrandLogo />

      {showPayment && (
        <Card className={`mb-6 overflow-hidden ${PANEL} bg-white shadow-sm`} data-testid="card-invoice-payment">
          <CardHeader className="px-4 py-4 sm:px-6" style={{ backgroundColor: BRAND_COLOR }}>
            <CardTitle className="text-lg text-white">{paymentTitle}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-5 px-4 py-5 sm:px-6">
            <PaymentStatusPanel pay={pay} square hideProgress hideWhenUnavailable />
            {progress && !pay.loading && (
              <PaymentProgress progress={progress} bare className="border-t border-slate-200 pt-5 first:border-0 first:pt-0" />
            )}
          </CardContent>
        </Card>
      )}

      <Card className={`mb-6 overflow-hidden ${PANEL} bg-white shadow-sm`}>
        {/* Maroon accent bar: the same industrial language as the quote */}
        <div className="h-1 w-full" style={{ backgroundColor: BRAND_COLOR }} />
        <CardHeader className="border-b border-slate-200 bg-white px-4 sm:px-6">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <FileText className="h-5 w-5 shrink-0" style={{ color: BRAND_COLOR }} aria-hidden />
              <CardTitle className="text-lg font-bold tracking-tight text-slate-900 [overflow-wrap:anywhere] sm:text-xl">
                Invoice #{invoice.invoiceNumber}
              </CardTitle>
            </div>
            <span className="shrink-0 pl-7 text-sm text-slate-500 sm:pl-0">{formatDate(invoice.createdAt)}</span>
          </div>
        </CardHeader>

        <CardContent className="space-y-6 bg-white px-4 py-6 sm:px-6">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className={`${PANEL} bg-slate-50 p-4`}>
              <h3 className={LABEL}>Billed to</h3>
              <p className="font-semibold text-slate-900" data-testid="text-customer-name">
                {invoice.customerName || "Customer"}
              </p>
              {invoice.serviceAddress && (
                <p className="text-sm text-slate-600" data-testid="text-service-address">
                  {invoice.billingAddress && invoice.billingAddress !== invoice.serviceAddress ? "Service address: " : ""}
                  {invoice.serviceAddress}
                </p>
              )}
              {invoice.billingAddress && invoice.billingAddress !== invoice.serviceAddress && (
                <p className="text-sm text-slate-600" data-testid="text-billing-address">
                  Bill to: {invoice.billingAddress}
                </p>
              )}
            </div>
            {statusInfo && (
              <div className={`${PANEL} bg-slate-50 p-4`}>
                <h3 className={LABEL}>Status</h3>
                <p className={`font-semibold ${statusInfo.className}`} data-testid="text-invoice-status">
                  {statusInfo.label}
                </p>
                {invoice.dueDate && payState !== "paid" && (
                  <p className="text-sm text-slate-600">Due {formatDate(invoice.dueDate)}</p>
                )}
                {invoice.paidAt && <p className="text-sm text-slate-600">Paid on {formatDate(invoice.paidAt)}</p>}
              </div>
            )}
          </div>

          <div>
            <h3 className="mb-3 font-semibold text-slate-700">Invoice details</h3>
            <div className={`overflow-hidden ${PANEL}`}>
              <table className="w-full">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="px-3 py-2.5 text-left text-sm font-semibold text-slate-700 sm:px-4">Description</th>
                    <th className="w-12 px-1 py-2.5 text-center text-sm font-semibold text-slate-700 sm:w-20 sm:px-4">Qty</th>
                    <th className="w-[6.5rem] px-3 py-2.5 text-right text-sm font-semibold text-slate-700 sm:w-32 sm:px-4">Price</th>
                  </tr>
                </thead>
                <tbody>
                  {lineItems.length > 0 ? (
                    lineItems.map((item, idx) => {
                      const qty = parseFloat(item.quantity?.toString() || "1");
                      return (
                        <tr key={item.id} className={idx % 2 === 1 ? "bg-slate-50" : ""}>
                          <td className="px-3 py-3 align-top sm:px-4">
                            <p className="whitespace-pre-line text-sm font-medium text-slate-900 [overflow-wrap:anywhere]">
                              {item.description}
                            </p>
                            {item.partNumber && <p className="text-xs text-slate-500">Part #: {item.partNumber}</p>}
                            {qty !== 1 && (
                              <p className="text-xs tabular-nums text-slate-500">
                                {qty} × {formatCurrency(item.unitPrice)}
                              </p>
                            )}
                          </td>
                          <td className="px-1 py-3 text-center align-top text-sm tabular-nums text-slate-600 sm:px-4">{qty}</td>
                          <td className="px-3 py-3 text-right align-top text-sm font-medium tabular-nums text-slate-900 sm:px-4">
                            {formatCurrency(item.lineTotal)}
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan={3} className="px-4 py-6 text-center text-sm italic text-slate-500">
                        No items listed
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className={`space-y-2 ${PANEL} bg-slate-50 p-4`}>
            <div className="flex justify-between gap-4 text-sm">
              <span className="text-slate-600">Subtotal</span>
              <span className="font-medium tabular-nums text-slate-900">{formatCurrency(invoice.subtotal)}</span>
            </div>
            {laborTotal > 0 && (
              <div className="flex justify-between gap-4 text-sm">
                <span className="text-slate-600">Labor</span>
                <span className="font-medium tabular-nums text-slate-900">{formatCurrency(invoice.laborTotal)}</span>
              </div>
            )}
            <div
              className="flex justify-between gap-4 border-t border-slate-200 pt-2 text-xl font-bold"
              style={{ color: BRAND_COLOR }}
            >
              <span>Total</span>
              <span className="tabular-nums" data-testid="text-invoice-total">
                {formatCurrency(invoice.total)}
              </span>
            </div>
            {amountPaid > 0 && invoice.status !== "paid" && (
              <>
                <div className="flex justify-between gap-4 text-sm text-green-700">
                  <span>Amount paid</span>
                  <span className="tabular-nums">-{formatCurrency(invoice.amountPaid)}</span>
                </div>
                <div className="flex justify-between gap-4 border-t border-slate-200 pt-2 text-base font-bold text-slate-900">
                  {/* A job billed in stages: the rest is not all due yet. */}
                  <span>{progress ? "Remaining on this job" : "Balance due"}</span>
                  <span className="tabular-nums" data-testid="text-invoice-balance">
                    {formatCurrency(invoice.balanceDue)}
                  </span>
                </div>
              </>
            )}
          </div>

          {invoice.notes && (
            <div>
              <h3 className="mb-2 font-semibold text-slate-700">Notes</h3>
              <p className="whitespace-pre-wrap text-sm text-slate-600 [overflow-wrap:anywhere]">{invoice.notes}</p>
            </div>
          )}
        </CardContent>
      </Card>

      <footer className="mt-8 text-center text-sm text-slate-500">
        <p>{BRAND_NAME} • Professional HVAC Service Solutions</p>
        <p>{OFFICE_PHONE} • Thank you for your business!</p>
      </footer>
    </Shell>
  );
}
