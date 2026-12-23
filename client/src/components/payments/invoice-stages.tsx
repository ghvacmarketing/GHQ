// The payment schedule on a progress invoice, for the office: one invoice for
// the whole job, collected in stages. Staff plan the stages (by amount or by
// percent), and ask the customer for each one by hand ("Request payment").
//
// Whether a stage is paid is worked out by the server from what has been
// received, in order, whatever way it was paid. Nothing here marks anything
// paid, and only a requested stage can be paid online. The required deposit
// is fixed: it can't be renamed, changed, removed or un-requested.
//
// <JobBilling /> is the same schedule read-only, for the project page.

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import {
  ArrowRightLeft,
  CheckCircle2,
  Circle,
  CircleDot,
  ListChecks,
  Loader2,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  Send,
  Trash2,
  Undo2,
} from "lucide-react";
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
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/hooks/use-toast";
import { crmFetch } from "@/lib/crmAuth";
import { cn } from "@/lib/utils";
import { surchargeFor, surchargeLabel } from "@shared/payment-fees";
import { centsToMoney, type PayProgress, type PayStageView } from "@shared/payment-status";
import { staffPayKey, useStaffPayment } from "./staff-payment";

const STAGE_CHIP = {
  paid: { label: "Paid", className: "bg-green-100 text-green-800" },
  due: { label: "Due now", className: "bg-amber-100 text-amber-900" },
  upcoming: { label: "Not requested", className: "bg-slate-100 text-slate-600" },
} as const;

const PROJECT_STATUS: Record<string, string> = {
  lead: "Lead",
  proposal_sent: "Proposal sent",
  equipment_ordered: "Equipment ordered",
  equipment_arrived: "Equipment arrived",
  in_progress: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
};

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

interface ProjectChoice {
  id: string;
  projectNumber: number | null;
  title: string | null;
  status: string | null;
  current: boolean;
}

const projectName = (p: Pick<ProjectChoice, "projectNumber" | "title">) =>
  [p.projectNumber ? `#${p.projectNumber}` : null, p.title].filter(Boolean).join(" · ") || "Project";

function StageIcon({ state }: { state: PayStageView["state"] }) {
  if (state === "paid") return <CheckCircle2 className="h-5 w-5 shrink-0 text-green-600" aria-hidden />;
  if (state === "due") return <CircleDot className="h-5 w-5 shrink-0 text-amber-600" aria-hidden />;
  return <Circle className="h-5 w-5 shrink-0 text-slate-300" aria-hidden />;
}

/** One line under a stage's name: its share, and anything worth knowing. */
function stageNote(s: PayStageView, isLast: boolean): string {
  return [
    `${trimNumber(s.percent, 1)}% of the job`,
    s.locked ? "required deposit" : null,
    s.state === "due" && s.requestedAt ? `requested ${shortDate(s.requestedAt)}` : null,
    s.state !== "paid" && s.paidCents > 0 ? `${centsToMoney(s.paidCents)} of it paid` : null,
    isLast && !s.locked && s.state !== "paid" ? "whatever is left" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

const SUMMARY_CELL = "flex min-w-0 items-baseline justify-between gap-3 px-3 py-2 sm:block sm:py-2.5";
const STATE_TEXT = { paid: "text-green-700", due: "text-amber-700", upcoming: "text-slate-600" } as const;

/** Where the job's money stands: paid, due now, still to collect. */
function ScheduleSummary({ progress, settled }: { progress: PayProgress; settled: boolean }) {
  const pct = progress.jobTotalCents > 0 ? Math.min(100, Math.round((progress.paidCents / progress.jobTotalCents) * 100)) : 0;
  const due = progress.dueNowCents > 0;
  return (
    <div>
      {/* Phones: three rows, label left and figure right. Wider: three columns. */}
      <dl className="grid divide-y divide-slate-200 rounded-md border border-slate-200 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <div className={SUMMARY_CELL} data-testid="stages-summary">
          <dt className="text-xs text-slate-500">Paid</dt>
          <div className="min-w-0 text-right sm:mt-0.5 sm:text-left">
            <dd className="text-base font-semibold tabular-nums text-slate-900">{centsToMoney(progress.paidCents)}</dd>
            <dd className="text-xs tabular-nums text-slate-500">
              {pct}% of {centsToMoney(progress.jobTotalCents)}
            </dd>
          </div>
        </div>
        <div className={cn(SUMMARY_CELL, due && "bg-amber-50")} data-testid="stages-due-now">
          <dt className={cn("text-xs", due ? "text-amber-800" : "text-slate-500")}>Due now</dt>
          <div className="min-w-0 text-right sm:mt-0.5 sm:text-left">
            <dd className={cn("text-base font-semibold tabular-nums", due ? "text-amber-900" : "text-slate-900")}>
              {due ? centsToMoney(progress.dueNowCents) : "Nothing"}
            </dd>
            <dd className={cn("text-xs [overflow-wrap:anywhere]", due ? "text-amber-800" : "text-slate-500")}>
              {due ? progress.dueLabel || "Requested" : settled ? "Paid in full" : "Request a stage to collect"}
            </dd>
          </div>
        </div>
        <div className={SUMMARY_CELL}>
          <dt className="text-xs text-slate-500">Still to collect</dt>
          <div className="min-w-0 text-right sm:mt-0.5 sm:text-left">
            <dd className="text-base font-semibold tabular-nums text-slate-900">{centsToMoney(progress.remainingCents)}</dd>
            <dd className="text-xs text-slate-500">of the job price</dd>
          </div>
        </div>
      </dl>
      <div
        className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-100"
        role="progressbar"
        aria-label="Amount paid toward the job price"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div className="h-full rounded-full bg-green-600 transition-[width] duration-500 motion-reduce:transition-none" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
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
  const [moving, setMoving] = useState(false);
  const [moveTo, setMoveTo] = useState("");

  const projectsKey = ["/api/crm/invoices", invoiceId, "project-options"] as const;
  const { data: projectData } = useQuery<{ currentProjectId: string | null; projects: ProjectChoice[] }>({
    queryKey: projectsKey as unknown as unknown[],
    queryFn: async () => {
      const res = await crmFetch(`/api/crm/invoices/${invoiceId}/project-options`);
      if (!res.ok) throw new Error("Could not load this customer's projects");
      return res.json();
    },
    staleTime: 30_000,
  });

  const progress = data?.status.progress || null;
  if (!progress || progress.stages.length === 0) return null;

  const stages = progress.stages;
  const last = stages[stages.length - 1];
  // Stages are collected in order, so the next one to ask for stands out.
  const nextUpId = stages.find((s) => s.state === "upcoming")?.id || null;
  const settled = data?.status.state === "paid" || progress.remainingCents <= 0;
  const inFlight = data?.status.state === "processing" || data?.status.state === "confirming";
  // A new stage comes out of the last one. When that is the fixed deposit there is nothing to take it from.
  const canAdd = !settled && !last.locked;

  const projects = projectData?.projects || [];
  const currentProject = projects.find((p) => p.current) || null;
  const otherProjects = projects.filter((p) => !p.current);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: staffPayKey("invoice", invoiceId) as unknown as unknown[] });
    for (const key of refreshKeys || []) void queryClient.invalidateQueries({ queryKey: key as unknown[] });
  };

  /** Run one change; say what happened; refresh. Returns true when it saved. */
  const run = async (key: string, work: () => Promise<unknown>, done: { title: string; description: string }): Promise<boolean> => {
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

  const confirmMove = async () => {
    const target = projects.find((p) => p.id === moveTo);
    if (!target) return;
    const ok = await run(
      "move",
      async () => {
        const res = await crmFetch(`/api/crm/invoices/${invoiceId}/project`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId: target.id }),
        });
        const reply = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((reply as any)?.error || (reply as any)?.message || "The invoice could not be moved.");
        await queryClient.invalidateQueries({ queryKey: projectsKey as unknown as unknown[] });
      },
      { title: "Invoice moved", description: `This job's invoice and quote are now on ${projectName(target)}.` },
    );
    if (ok) setMoving(false);
  };

  // Requesting a stage asks for every unpaid stage before it too.
  const requestTotalCents = toRequest
    ? (() => {
        const idx = stages.findIndex((s) => s.id === toRequest.id);
        const through = stages.slice(0, idx + 1).reduce((sum, s) => sum + s.amountCents, 0);
        return Math.max(0, through - progress.paidCents);
      })()
    : 0;
  const requestCardFeeCents = Math.round(surchargeFor("card", requestTotalCents / 100) * 100);

  const rowBusy = !!busy || inFlight;

  return (
    <Card className={className} data-testid="invoice-stages">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <ListChecks className="h-4 w-4 text-slate-500" />
            Payment schedule
          </CardTitle>
          {canAdd && (
            <Button variant="outline" size="sm" onClick={openAdd} disabled={rowBusy} data-testid="button-add-stage">
              <Plus className="mr-1.5 h-4 w-4" />
              Add stage
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <ScheduleSummary progress={progress} settled={settled} />

        {inFlight && (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">
            A payment is in progress on this invoice. The schedule can be changed once it finishes.
          </p>
        )}

        <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
          {stages.map((s) => {
            const chip = STAGE_CHIP[s.state];
            const isLast = s.id === last.id;
            // The required deposit is fixed until it is paid, and its name stays after.
            const editable = s.state !== "paid" && !s.locked;
            const hasActions = s.state === "upcoming" || (s.state === "due" && !!onSend) || editable;
            return (
              <li
                key={s.id}
                className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-3 py-3 lg:grid-cols-[1.25rem_minmax(0,1fr)_6.5rem_6.75rem_12.5rem] lg:items-center"
                data-testid={`stage-row-${s.state}`}
                data-locked={s.locked ? "true" : undefined}
              >
                <StageIcon state={s.state} />
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 text-sm font-medium leading-snug text-slate-900">
                    <span className="min-w-0 [overflow-wrap:anywhere]">{s.name}</span>
                    {s.locked && (
                      <span title="Required deposit. It can't be changed or removed." className="inline-flex shrink-0" data-testid="icon-stage-locked">
                        <Lock className="h-3.5 w-3.5 text-slate-400" aria-label="Fixed" />
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-slate-500">
                    {/* Narrow screens say the state here; wide ones have a column for it. */}
                    <span className={cn("font-medium lg:hidden", STATE_TEXT[s.state])}>{chip.label} · </span>
                    {stageNote(s, isLast)}
                  </p>
                </div>
                <span className="text-right text-sm font-semibold tabular-nums text-slate-900">{centsToMoney(s.amountCents)}</span>
                <div className={cn("col-span-2 col-start-2 items-center justify-end gap-2 lg:contents", hasActions ? "flex" : "hidden")}>
                  <span className="hidden lg:block">
                    <span className={cn("inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium", chip.className)}>
                      {chip.label}
                    </span>
                  </span>
                  <div className="flex min-h-8 items-center justify-end gap-1">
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
                    {s.state === "due" && onSend && (
                      <Button variant="outline" size="sm" onClick={onSend} disabled={rowBusy} data-testid="button-send-stage">
                        <Send className="mr-1.5 h-4 w-4" />
                        Send to customer
                      </Button>
                    )}
                    {editable && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 shrink-0 text-slate-500"
                            disabled={rowBusy}
                            aria-label={`More for ${s.name}`}
                            data-testid="button-stage-menu"
                          >
                            {busy === `undo-${s.id}` || busy === `delete-${s.id}` ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <MoreHorizontal className="h-4 w-4" />
                            )}
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-48">
                          <DropdownMenuItem onSelect={() => openEdit(s)} data-testid="button-edit-stage">
                            <Pencil className="mr-2 h-4 w-4" />
                            Edit stage
                          </DropdownMenuItem>
                          {s.state === "due" && (
                            <DropdownMenuItem onSelect={() => void undoRequest(s)} data-testid="button-undo-request">
                              <Undo2 className="mr-2 h-4 w-4" />
                              Undo request
                            </DropdownMenuItem>
                          )}
                          {!isLast && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onSelect={() => setToDelete(s)}
                                className="text-red-600 focus:text-red-700"
                                data-testid="button-delete-stage"
                              >
                                <Trash2 className="mr-2 h-4 w-4" />
                                Remove stage
                              </DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>

        <div className="space-y-2 text-xs text-slate-500">
          <p>
            Stages are collected in order and always add up to the job price.
            {stages.some((s) => s.locked && s.state !== "paid") ? " The required deposit is fixed until it is paid." : ""} Paying by card adds a{" "}
            {surchargeLabel("card")} convenience fee on top of each payment. The customer pays it, and it is not part of these amounts.
          </p>
          {(projectHref || quoteHref) && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="stages-job-links">
              <span>This is the one invoice for this job.</span>
              {projectHref && (
                <Link href={projectHref} className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900" data-testid="link-stage-project">
                  {currentProject ? `Project ${projectName(currentProject)}` : "Open project"}
                </Link>
              )}
              {projectHref && (
                <button
                  type="button"
                  onClick={() => {
                    setMoveTo("");
                    setMoving(true);
                  }}
                  disabled={rowBusy}
                  className="inline-flex items-center gap-1 font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900 disabled:opacity-50"
                  data-testid="button-change-project"
                >
                  <ArrowRightLeft className="h-3 w-3" aria-hidden />
                  Change project
                </button>
              )}
              {quoteHref && (
                <Link href={quoteHref} className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900">
                  Open quote
                </Link>
              )}
            </p>
          )}
        </div>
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
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                {toRequest && (
                  <>
                    <p>
                      "{toRequest.name}" becomes due on the customer's invoice page and they can pay{" "}
                      <span className="font-semibold text-slate-900">{centsToMoney(requestTotalCents)}</span> online
                      {requestTotalCents !== toRequest.amountCents - toRequest.paidCents ? " (this includes earlier stages that are not paid yet)" : ""}.
                      Nothing is sent to the customer until you send the invoice, which is the next step.
                    </p>
                    {requestCardFeeCents > 0 && (
                      <p data-testid="request-card-fee">
                        If they pay by card, the {surchargeLabel("card")} convenience fee ({centsToMoney(requestCardFeeCents)}) is added on top, so the card
                        is charged <span className="font-semibold text-slate-900">{centsToMoney(requestTotalCents + requestCardFeeCents)}</span>. The fee
                        never comes out of the job price.
                      </p>
                    )}
                  </>
                )}
              </div>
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

      {/* Put the invoice on another of the customer's projects */}
      <Dialog open={moving} onOpenChange={(open) => !open && busy !== "move" && setMoving(false)}>
        <DialogContent className="sm:max-w-md" data-testid="dialog-change-project">
          <DialogHeader>
            <DialogTitle>Move this invoice to another project</DialogTitle>
            <DialogDescription>
              The invoice, its quote and any Install Planner block for the job move together, so the job stays on one project.
            </DialogDescription>
          </DialogHeader>
          {currentProject && (
            <p className="text-sm text-slate-600">
              Now on <span className="font-medium text-slate-900">{projectName(currentProject)}</span>.
            </p>
          )}
          {otherProjects.length === 0 ? (
            <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-3 text-sm text-slate-600" data-testid="change-project-empty">
              This customer has no other projects. Create the project first, then come back here to move the invoice onto it.
            </p>
          ) : (
            <RadioGroup value={moveTo} onValueChange={setMoveTo} className="max-h-64 gap-0 overflow-y-auto rounded-md border border-slate-200">
              {otherProjects.map((p) => (
                <Label
                  key={p.id}
                  htmlFor={`move-${p.id}`}
                  className="flex cursor-pointer items-center gap-3 border-b border-slate-100 px-3 py-2.5 font-normal last:border-0 hover:bg-slate-50"
                >
                  <RadioGroupItem value={p.id} id={`move-${p.id}`} data-testid="radio-move-project" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-slate-900 [overflow-wrap:anywhere]">{projectName(p)}</span>
                    <span className="block text-xs text-slate-500">{PROJECT_STATUS[p.status || ""] || (p.status || "").replace(/_/g, " ")}</span>
                  </span>
                </Label>
              ))}
            </RadioGroup>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setMoving(false)} disabled={busy === "move"}>
              Cancel
            </Button>
            <Button onClick={() => void confirmMove()} disabled={!moveTo || busy === "move"} data-testid="button-confirm-move">
              {busy === "move" && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              Move invoice
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

/** One line for an invoice list: how far along a job paid in stages is. */
export function JobBillingLine({ invoiceId }: { invoiceId: string }) {
  const { data } = useStaffPayment("invoice", invoiceId);
  const p = data?.status.progress;
  if (!p || p.stages.length === 0) return null;
  const paid = p.stages.filter((s) => s.state === "paid").length;
  return (
    <p className="text-xs text-slate-600" data-testid="job-billing-line">
      Paid in stages: {paid} of {p.stages.length} paid.{" "}
      {p.dueNowCents > 0
        ? `${centsToMoney(p.dueNowCents)} due now${p.dueLabel ? ` (${p.dueLabel})` : ""}.`
        : p.remainingCents > 0
          ? "Nothing due right now."
          : "Paid in full."}
    </p>
  );
}

/**
 * The project page's view of the job's one invoice: where the money stands
 * and which stage is next. Read-only; stages are requested and changed on
 * the invoice itself.
 */
export function JobBilling({ invoiceId, invoiceNumber, className }: { invoiceId: string; invoiceNumber?: string | null; className?: string }) {
  const { data, isLoading } = useStaffPayment("invoice", invoiceId);
  const progress = data?.status.progress || null;
  if (isLoading) {
    return (
      <Card className={className}>
        <CardContent className="space-y-3 p-4">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-24 w-full" />
        </CardContent>
      </Card>
    );
  }
  if (!progress || progress.stages.length === 0) return null;
  const stages = progress.stages;
  const last = stages[stages.length - 1];
  const settled = data?.status.state === "paid" || progress.remainingCents <= 0;
  const inFlight = data?.status.state === "processing" || data?.status.state === "confirming";
  const nextUp = stages.find((s) => s.state === "upcoming") || null;

  return (
    <Card className={className} data-testid="job-billing">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex flex-wrap items-center gap-x-2 gap-y-1 text-base">
            <ListChecks className="h-4 w-4 text-slate-500" />
            Job billing
            {invoiceNumber && <span className="text-sm font-normal text-slate-500">Invoice #{invoiceNumber}</span>}
          </CardTitle>
          <Link href={`/crm/invoices/${invoiceId}`} className={buttonVariants({ variant: "outline", size: "sm" })} data-testid="link-job-billing-invoice">
            Open invoice
          </Link>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <ScheduleSummary progress={progress} settled={settled} />
        {inFlight && (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">
            A payment is in progress on this invoice.
          </p>
        )}
        <ol className="divide-y divide-slate-100 rounded-md border border-slate-200">
          {stages.map((s) => {
            const chip = STAGE_CHIP[s.state];
            return (
              <li
                key={s.id}
                className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-3 py-2.5 sm:grid-cols-[1.25rem_minmax(0,1fr)_6.5rem_6.75rem] sm:items-center"
                data-testid={`job-billing-stage-${s.state}`}
              >
                <StageIcon state={s.state} />
                <div className="min-w-0">
                  <p className="text-sm font-medium leading-snug text-slate-900 [overflow-wrap:anywhere]">{s.name}</p>
                  <p className="text-xs text-slate-500">
                    <span className={cn("font-medium sm:hidden", STATE_TEXT[s.state])}>{chip.label} · </span>
                    {stageNote(s, s.id === last.id)}
                  </p>
                </div>
                <span className="text-right text-sm font-semibold tabular-nums text-slate-900">{centsToMoney(s.amountCents)}</span>
                <span className="hidden sm:block">
                  <span className={cn("inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium", chip.className)}>
                    {chip.label}
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
        <p className="text-xs text-slate-500" data-testid="job-billing-next">
          {settled
            ? "This job is paid in full."
            : progress.dueNowCents > 0
              ? `Waiting on the customer: ${centsToMoney(progress.dueNowCents)} is due${progress.dueLabel ? ` (${progress.dueLabel})` : ""}.`
              : nextUp
                ? `Nothing is due right now. Next to request: ${nextUp.name} (${centsToMoney(nextUp.amountCents - nextUp.paidCents)}).`
                : "Nothing is due right now."}{" "}
          Stages are requested and changed on the invoice.
        </p>
      </CardContent>
    </Card>
  );
}
