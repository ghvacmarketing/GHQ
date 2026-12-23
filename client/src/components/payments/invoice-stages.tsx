// The payment schedule on a progress invoice, for the office: one invoice for
// the whole job, collected in stages. Staff plan the stages (by amount or by
// percent), and ask the customer for each one by hand ("Request payment").
//
// Whether a stage is paid is worked out by the server from what has been
// received, in order, whatever way it was paid. Nothing here marks anything
// paid, and only a requested stage can be paid online.

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { CheckCircle2, Circle, CircleDot, ListChecks, Loader2, Pencil, Plus, Send, Trash2, Undo2 } from "lucide-react";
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
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/hooks/use-toast";
import { crmFetch } from "@/lib/crmAuth";
import { cn } from "@/lib/utils";
import { centsToMoney, type PayProgress, type PayStageView } from "@shared/payment-status";
import { staffPayKey, useStaffPayment } from "./staff-payment";

const STAGE_CHIP = {
  paid: { label: "Paid", className: "bg-green-100 text-green-800" },
  due: { label: "Due now", className: "bg-amber-100 text-amber-900" },
  upcoming: { label: "Not requested", className: "bg-slate-100 text-slate-600" },
} as const;

function shortDate(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
}

/** "2500" / "2,500.00" / "$2,500" -> cents, or null when it isn't a number. */
function parseMoney(raw: string): number | null {
  const n = parseFloat(raw.replace(/[$,\s]/g, ""));
  return isFinite(n) ? Math.round(n * 100) : null;
}

const trimNumber = (n: number, places: number) => String(Math.round(n * 10 ** places) / 10 ** places);

async function callStages(url: string, method: string, body?: unknown): Promise<PayProgress> {
  const res = await crmFetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as any)?.error || (data as any)?.message || "That didn't save. Please try again.");
  return (data as { progress: PayProgress }).progress;
}

type Editor = { mode: "add" } | { mode: "edit"; stage: PayStageView; isLast: boolean };

interface Props {
  invoiceId: string;
  /** Open the page's "Send Invoice" dialog (used after a stage is requested). */
  onSend?: () => void;
  /** Query keys to refresh after the schedule changes (the invoice itself). */
  refreshKeys?: ReadonlyArray<ReadonlyArray<unknown>>;
  /** The project and quote this invoice belongs to (CRM paths), if any. */
  projectHref?: string | null;
  quoteHref?: string | null;
  className?: string;
}

export function InvoiceStages({ invoiceId, onSend, refreshKeys, projectHref, quoteHref, className }: Props) {
  const queryClient = useQueryClient();
  const { data } = useStaffPayment("invoice", invoiceId);
  const [busy, setBusy] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [percent, setPercent] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [toRequest, setToRequest] = useState<PayStageView | null>(null);
  const [toDelete, setToDelete] = useState<PayStageView | null>(null);

  const progress = data?.status.progress || null;
  if (!progress || progress.stages.length === 0) return null;

  const stages = progress.stages;
  const last = stages[stages.length - 1];
  // Stages are collected in order, so the next one to ask for stands out.
  const nextUpId = stages.find((s) => s.state === "upcoming")?.id || null;
  const settled = data?.status.state === "paid" || progress.remainingCents <= 0;
  const inFlight = data?.status.state === "processing" || data?.status.state === "confirming";
  const pct = progress.jobTotalCents > 0 ? Math.min(100, Math.round((progress.paidCents / progress.jobTotalCents) * 100)) : 0;

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: staffPayKey("invoice", invoiceId) as unknown as unknown[] });
    for (const key of refreshKeys || []) void queryClient.invalidateQueries({ queryKey: key as unknown[] });
  };

  /** Run one change; say what happened; refresh. Returns true when it saved. */
  const run = async (key: string, work: () => Promise<PayProgress>, done: { title: string; description: string }): Promise<boolean> => {
    setBusy(key);
    try {
      await work();
      await refresh();
      toast({ title: done.title, description: done.description });
      return true;
    } catch (e: any) {
      toast({ variant: "destructive", title: "Nothing was changed", description: e?.message || "Please try again." });
      return false;
    } finally {
      setBusy(null);
    }
  };

  // ── add / edit form ───────────────────────────────────────────────────
  const openAdd = () => {
    setEditor({ mode: "add" });
    setName("");
    setAmount("");
    setPercent("");
    setFormError(null);
  };
  const openEdit = (stage: PayStageView) => {
    setEditor({ mode: "edit", stage, isLast: stage.id === last.id });
    setName(stage.name);
    setAmount((stage.amountCents / 100).toFixed(2));
    setPercent(trimNumber(stage.percent, 1));
    setFormError(null);
  };
  const onAmount = (raw: string) => {
    setAmount(raw);
    const cents = parseMoney(raw);
    setPercent(cents !== null && progress.jobTotalCents > 0 ? trimNumber((cents / progress.jobTotalCents) * 100, 1) : "");
    setFormError(null);
  };
  const onPercent = (raw: string) => {
    setPercent(raw);
    const p = parseFloat(raw.replace(/[%\s]/g, ""));
    setAmount(isFinite(p) ? (Math.round((progress.jobTotalCents * p) / 100) / 100).toFixed(2) : "");
    setFormError(null);
  };

  const editing = editor?.mode === "edit" ? editor.stage : null;
  const amountLocked = editor?.mode === "edit" && (editor.isLast || editor.stage.state === "paid");
  // What this stage may be at most: its own amount plus what the last stage holds, leaving the last one something.
  const roomCents = editor?.mode === "edit" && !editor.isLast ? editor.stage.amountCents + last.amountCents : last.amountCents;

  const submitEditor = async () => {
    if (!editor) return;
    const cleanName = name.trim();
    if (!cleanName) return setFormError("Give the stage a name, like \"Equipment arrived\".");
    const body: Record<string, unknown> = { name: cleanName };
    if (!amountLocked) {
      const cents = parseMoney(amount);
      if (cents === null || cents <= 0) return setFormError("Enter an amount or a percent.");
      if (cents >= roomCents) {
        return setFormError(
          `That leaves nothing for "${last.name}". Enter less than ${centsToMoney(roomCents)} so the stages add up to the job price.`,
        );
      }
      if (editing && cents < editing.paidCents) {
        return setFormError(`${centsToMoney(editing.paidCents)} is already paid toward this stage. It can't be less than that.`);
      }
      body.amount = (cents / 100).toFixed(2);
    }
    const ok =
      editor.mode === "add"
        ? await run("editor", () => callStages(`/api/crm/invoices/${invoiceId}/stages`, "POST", body), {
            title: "Stage added",
            description: `"${cleanName}" was added. It is not due until you request it.`,
          })
        : await run("editor", () => callStages(`/api/crm/invoices/${invoiceId}/stages/${editor.stage.id}`, "PATCH", body), {
            title: "Stage updated",
            description: `"${cleanName}" was saved. "${last.name}" adjusts so the stages add up to the job price.`,
          });
    if (ok) setEditor(null);
  };

  const confirmRequest = async () => {
    const stage = toRequest;
    if (!stage) return;
    setToRequest(null);
    const ok = await run(`request-${stage.id}`, () => callStages(`/api/crm/invoices/${invoiceId}/stages/${stage.id}/request`, "POST"), {
      title: "Payment requested",
      description: `"${stage.name}" is now due on the customer's invoice page. Send them the invoice so they know.`,
    });
    if (ok) onSend?.();
  };

  const undoRequest = (stage: PayStageView) =>
    run(`undo-${stage.id}`, () => callStages(`/api/crm/invoices/${invoiceId}/stages/${stage.id}/unrequest`, "POST"), {
      title: "Request taken back",
      description: `"${stage.name}" is no longer due. The customer can't pay it online until you request it again.`,
    });

  const confirmDelete = async () => {
    const stage = toDelete;
    if (!stage) return;
    setToDelete(null);
    await run(`delete-${stage.id}`, () => callStages(`/api/crm/invoices/${invoiceId}/stages/${stage.id}`, "DELETE"), {
      title: "Stage removed",
      description: `${centsToMoney(stage.amountCents)} went back into "${last.name}".`,
    });
  };

  // Requesting a stage asks for every unpaid stage before it too.
  const requestTotalCents = toRequest
    ? (() => {
        const idx = stages.findIndex((s) => s.id === toRequest.id);
        const through = stages.slice(0, idx + 1).reduce((sum, s) => sum + s.amountCents, 0);
        return Math.max(0, through - progress.paidCents);
      })()
    : 0;

  return (
    <Card className={className} data-testid="invoice-stages">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <ListChecks className="h-4 w-4 text-slate-500" />
            Payment schedule
          </CardTitle>
          {!settled && (
            <Button variant="outline" size="sm" onClick={openAdd} disabled={!!busy || inFlight} data-testid="button-add-stage">
              <Plus className="mr-1.5 h-4 w-4" />
              Add stage
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p className="text-sm text-slate-600" data-testid="stages-summary">
            <span className="text-base font-semibold tabular-nums text-slate-900">{centsToMoney(progress.paidCents)}</span> paid of the{" "}
            <span className="tabular-nums">{centsToMoney(progress.jobTotalCents)}</span> job price
          </p>
          <p className="text-sm tabular-nums text-slate-500">
            {pct}% paid · {centsToMoney(progress.remainingCents)} to go
          </p>
        </div>
        <div
          className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-100"
          role="progressbar"
          aria-label="Amount paid toward the job price"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <div className="h-full rounded-full bg-green-600 transition-[width] duration-500 motion-reduce:transition-none" style={{ width: `${pct}%` }} />
        </div>

        {!settled && (
          <p className="mt-3 text-sm text-slate-700" data-testid="stages-due-now">
            {progress.dueNowCents > 0 ? (
              <>
                <span className="font-semibold">Due now: {centsToMoney(progress.dueNowCents)}</span>
                {progress.dueLabel ? ` (${progress.dueLabel})` : ""}. The customer can pay this on their invoice page.
              </>
            ) : (
              "Nothing is due right now. The customer can't pay online until you request a stage."
            )}
          </p>
        )}
        {inFlight && (
          <p className="mt-2 text-sm text-amber-800">A payment is in progress on this invoice. The schedule can be changed once it finishes.</p>
        )}

        <ul className="mt-3 divide-y divide-slate-100 border-t border-slate-100">
          {stages.map((s) => {
            const chip = STAGE_CHIP[s.state];
            const isLast = s.id === last.id;
            const rowBusy = !!busy || inFlight;
            return (
              <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3" data-testid={`stage-row-${s.state}`}>
                {s.state === "paid" ? (
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-green-600" aria-hidden />
                ) : s.state === "due" ? (
                  <CircleDot className="h-5 w-5 shrink-0 text-amber-600" aria-hidden />
                ) : (
                  <Circle className="h-5 w-5 shrink-0 text-slate-300" aria-hidden />
                )}
                <div className="min-w-0 flex-1 basis-40">
                  <p className="text-sm font-medium leading-snug text-slate-900">{s.name}</p>
                  <p className="text-xs text-slate-500">
                    {trimNumber(s.percent, 1)}% of the job
                    {s.state === "due" && s.requestedAt ? ` · requested ${shortDate(s.requestedAt)}` : ""}
                    {s.state !== "paid" && s.paidCents > 0 ? ` · ${centsToMoney(s.paidCents)} of it paid` : ""}
                    {isLast && s.state !== "paid" ? " · whatever is left" : ""}
                  </p>
                </div>
                <span className="text-sm font-semibold tabular-nums text-slate-900">{centsToMoney(s.amountCents)}</span>
                <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", chip.className)}>{chip.label}</span>
                {s.state !== "paid" && (
                  <div className="ml-auto flex items-center gap-1">
                    {s.state === "upcoming" && (
                      <Button
                        size="sm"
                        variant={s.id === nextUpId ? "default" : "outline"}
                        onClick={() => setToRequest(s)}
                        disabled={rowBusy}
                        data-testid="button-request-stage"
                      >
                        {busy === `request-${s.id}` ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Send className="mr-1.5 h-4 w-4" />}
                        Request payment
                      </Button>
                    )}
                    {s.state === "due" && (
                      <>
                        {onSend && (
                          <Button variant="outline" size="sm" onClick={onSend} disabled={rowBusy} data-testid="button-send-stage">
                            <Send className="mr-1.5 h-4 w-4" />
                            Send to customer
                          </Button>
                        )}
                        <Button variant="ghost" size="sm" onClick={() => void undoRequest(s)} disabled={rowBusy} data-testid="button-undo-request">
                          {busy === `undo-${s.id}` ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Undo2 className="mr-1.5 h-4 w-4" />}
                          Undo request
                        </Button>
                      </>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => openEdit(s)}
                      disabled={rowBusy}
                      aria-label={`Edit ${s.name}`}
                      data-testid="button-edit-stage"
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    {!isLast && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-slate-500 hover:text-red-600"
                        onClick={() => setToDelete(s)}
                        disabled={rowBusy}
                        aria-label={`Remove ${s.name}`}
                        data-testid="button-delete-stage"
                      >
                        {busy === `delete-${s.id}` ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <p className="mt-2 text-xs text-slate-500">
          Stages are collected in order and always add up to the job price. Card fees are added on top when a customer pays by card and are not part of these numbers.
        </p>
        {(projectHref || quoteHref) && (
          <p className="mt-2 text-xs text-slate-500" data-testid="stages-job-links">
            This is the one invoice for this job.{" "}
            {projectHref && (
              <Link href={projectHref} className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900">
                Open project
              </Link>
            )}
            {projectHref && quoteHref && " · "}
            {quoteHref && (
              <Link href={quoteHref} className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900">
                Open quote
              </Link>
            )}
          </p>
        )}
      </CardContent>

      {/* Add / edit a stage */}
      <Dialog open={!!editor} onOpenChange={(open) => !open && busy !== "editor" && setEditor(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editor?.mode === "edit" ? "Edit stage" : "Add a stage"}</DialogTitle>
            <DialogDescription>
              {amountLocked
                ? editor?.mode === "edit" && editor.stage.state === "paid"
                  ? "This stage is paid, so only its name can change."
                  : `"${last.name}" is always whatever is left of the job price. You can rename it; its amount changes when the other stages change.`
                : `Enter a dollar amount or a percent of the ${centsToMoney(progress.jobTotalCents)} job price. It comes out of "${last.name}" (${centsToMoney(last.amountCents)}).`}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="stage-name">Stage name</Label>
              <Input
                id="stage-name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setFormError(null);
                }}
                placeholder="Equipment arrived"
                maxLength={80}
                autoFocus
                data-testid="input-stage-name"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="stage-amount">Amount ($)</Label>
                <Input
                  id="stage-amount"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => onAmount(e.target.value)}
                  placeholder="2500.00"
                  disabled={amountLocked}
                  className="tabular-nums"
                  data-testid="input-stage-amount"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="stage-percent">Percent (%)</Label>
                <Input
                  id="stage-percent"
                  inputMode="decimal"
                  value={percent}
                  onChange={(e) => onPercent(e.target.value)}
                  placeholder="25"
                  disabled={amountLocked}
                  className="tabular-nums"
                  data-testid="input-stage-percent"
                />
              </div>
            </div>
            {formError && (
              <p className="text-sm text-red-600" role="alert" data-testid="stage-form-error">
                {formError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditor(null)} disabled={busy === "editor"}>
              Cancel
            </Button>
            <Button onClick={() => void submitEditor()} disabled={busy === "editor"} data-testid="button-save-stage">
              {busy === "editor" && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              {editor?.mode === "edit" ? "Save stage" : "Add stage"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Request a stage */}
      <AlertDialog open={!!toRequest} onOpenChange={(open) => !open && setToRequest(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Request this payment?</AlertDialogTitle>
            <AlertDialogDescription>
              {toRequest && (
                <>
                  "{toRequest.name}" becomes due on the customer's invoice page and they can pay{" "}
                  <span className="font-semibold text-slate-900">{centsToMoney(requestTotalCents)}</span> online
                  {requestTotalCents !== toRequest.amountCents - toRequest.paidCents ? " (this includes earlier stages that are not paid yet)" : ""}. Nothing is sent
                  to the customer until you send the invoice, which is the next step.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-request">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmRequest()} data-testid="button-confirm-request">
              Request payment
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Remove a stage */}
      <AlertDialog open={!!toDelete} onOpenChange={(open) => !open && setToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this stage?</AlertDialogTitle>
            <AlertDialogDescription>
              {toDelete && (
                <>
                  "{toDelete.name}" is removed and its {centsToMoney(toDelete.amountCents)} goes back into "{last.name}". The job price does not change.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDelete()} className="bg-red-600 hover:bg-red-700" data-testid="button-confirm-delete-stage">
              Remove stage
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
