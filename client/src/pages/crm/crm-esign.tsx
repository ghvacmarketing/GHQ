import { useEffect, useState, useRef, useMemo } from "react";
import { useLocation } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { getQueryFn, apiRequest, queryClient } from "@/lib/queryClient";
import { CrmLayout } from "@/components/crm/crm-layout";
import { StatCard, SectionCard, EmptyState } from "@/components/crm/ui-kit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { StatusDot } from "@/components/ui/status-dot";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { useUpload } from "@/hooks/use-upload";
import { IndustrialTabs } from "@/components/crm/industrial-tabs";
import {
  PenLine, Plus, FileText, Loader2, Trash2, Upload, CheckCircle2, Send,
  Download, FileUp, Search, Filter, Link2,
} from "lucide-react";
import { format } from "date-fns";
import type { CrmUser, SignatureDocument } from "@shared/schema";

type DocWithCounts = SignatureDocument & { recipientCount: number; signedCount: number };

const STATUS_STYLES: Record<string, string> = {
  draft: "bg-muted text-muted-foreground border-border",
  sent: "bg-blue-500/10 text-blue-600 border-blue-500/20 dark:text-blue-300",
  completed: "bg-emerald-500/10 text-emerald-600 border-emerald-500/20 dark:text-emerald-300",
  voided: "bg-red-500/10 text-red-600 border-red-500/20 dark:text-red-300",
};

const STATUS_LABELS: Record<string, string> = {
  draft: "Draft",
  sent: "Out for signature",
  completed: "Completed",
  voided: "Voided",
};

export default function CrmEsign() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { data: currentUser, isLoading: authLoading } = useQuery<CrmUser | null>({
    queryKey: ["/api/crm/auth/me"],
    queryFn: getQueryFn({ on401: "returnNull" }),
  });

  useEffect(() => {
    if (!authLoading && !currentUser) navigate("/crm/login");
  }, [authLoading, currentUser, navigate]);

  const { data: docs = [], isLoading } = useQuery<DocWithCounts[]>({
    queryKey: ["/api/crm/signature-documents"],
    enabled: !!currentUser,
  });

  const [dialogOpen, setDialogOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [copyingLinkId, setCopyingLinkId] = useState<string | null>(null);

  // Copy a sent document's signing link without opening it. With several
  // recipients the links differ per person, so we open the editor instead.
  const copySigningLink = async (docId: string) => {
    setCopyingLinkId(docId);
    try {
      const res = await apiRequest("GET", `/api/crm/signature-documents/${docId}`);
      const detail = await res.json();
      const recipients = ((detail.recipients || []) as Array<{ token?: string | null; status: string; email: string }>).filter((r) => r.token);
      if (recipients.length === 0) {
        toast({ title: "No signing links yet", description: "Send the document first.", variant: "destructive" });
        return;
      }
      if (recipients.length > 1) {
        navigate(`/crm/esign/${docId}`);
        toast({ title: "Multiple recipients", description: "Copy each person's signing link from the Recipients panel." });
        return;
      }
      const target = recipients[0];
      await navigator.clipboard?.writeText(`${window.location.origin}/sign/${target.token}`);
      toast({ title: "Signing link copied", description: target.email });
    } catch {
      toast({ title: "Could not get signing link", variant: "destructive" });
    } finally {
      setCopyingLinkId(null);
    }
  };
  const [search, setSearch] = useState("");
  const [view, setView] = useState<"overview" | "list">("list");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [depositFilter, setDepositFilter] = useState<string>("all");

  const { uploadFile, isUploading } = useUpload();

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!pendingFile) throw new Error("Please choose a PDF file");
      const uploaded = await uploadFile(pendingFile);
      if (!uploaded) throw new Error("File upload failed");
      const res = await apiRequest("POST", "/api/crm/signature-documents", {
        title: title.trim() || pendingFile.name.replace(/\.pdf$/i, ""),
        originalObjectPath: uploaded.objectPath,
        message: message.trim() || undefined,
      });
      return res.json();
    },
    onSuccess: (doc: SignatureDocument) => {
      queryClient.invalidateQueries({ queryKey: ["/api/crm/signature-documents"] });
      setDialogOpen(false);
      setTitle(""); setMessage(""); setPendingFile(null);
      navigate(`/crm/esign/${doc.id}`);
    },
    onError: (e: Error) => toast({ title: "Could not create document", description: e.message, variant: "destructive" }),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => apiRequest("DELETE", `/api/crm/signature-documents/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/crm/signature-documents"] });
      setDeleteId(null);
      toast({ title: "Document deleted" });
    },
    onError: (e: Error) => toast({ title: "Could not delete", description: e.message, variant: "destructive" }),
  });

  // Repair tool: re-upload a document's original PDF (for files stranded in the
  // old storage) — completed docs get re-flattened with the stored signatures.
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const [restoreTargetId, setRestoreTargetId] = useState<string | null>(null);
  const restoreMutation = useMutation({
    mutationFn: async ({ id, file }: { id: string; file: File }) => {
      const uploaded = await uploadFile(file);
      if (!uploaded) throw new Error("File upload failed");
      const res = await apiRequest("POST", `/api/crm/signature-documents/${id}/restore-original`, {
        objectPath: uploaded.objectPath,
      });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/crm/signature-documents"] });
      toast({ title: "Document restored", description: "The PDF was re-attached and the signed copy rebuilt." });
    },
    onError: (e: Error) => toast({ title: "Restore failed", description: e.message, variant: "destructive" }),
  });
  const handleRestorePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (restoreInputRef.current) restoreInputRef.current.value = "";
    if (!f || !restoreTargetId) return;
    if (f.type !== "application/pdf") {
      toast({ title: "PDF only", description: "Please choose a PDF file.", variant: "destructive" });
      return;
    }
    restoreMutation.mutate({ id: restoreTargetId, file: f });
    setRestoreTargetId(null);
  };

  const handleFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (f.type !== "application/pdf") {
      toast({ title: "PDF only", description: "Please choose a PDF file.", variant: "destructive" });
      return;
    }
    if (f.size > 25 * 1024 * 1024) {
      toast({ title: "File too large", description: "Maximum size is 25MB.", variant: "destructive" });
      return;
    }
    setPendingFile(f);
    if (!title) setTitle(f.name.replace(/\.pdf$/i, ""));
  };

  const stats = useMemo(() => {
    return {
      total: docs.length,
      draft: docs.filter((d) => d.status === "draft").length,
      sent: docs.filter((d) => d.status === "sent").length,
      completed: docs.filter((d) => d.status === "completed").length,
      voided: docs.filter((d) => d.status === "voided").length,
    };
  }, [docs]);

  const overviewStats = useMemo(() => {
    const completedDocs = docs.filter((d) => d.status === "completed" && d.sentAt && d.completedAt);
    const avgTurnaroundHrs = completedDocs.length
      ? completedDocs.reduce((sum, d) => sum + (new Date(d.completedAt!).getTime() - new Date(d.sentAt!).getTime()), 0) / completedDocs.length / 36e5
      : null;
    const sentOrDone = docs.filter((d) => d.status === "sent" || d.status === "completed").length;
    const completionRate = sentOrDone > 0 ? Math.round((stats.completed / sentOrDone) * 100) : null;
    const depositsCollected = docs.reduce((sum, d) => sum + (d.depositPaidAt ? (d.depositAmountCents || 0) : 0), 0) / 100;
    const months: { key: string; label: string; count: number }[] = [];
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const dte = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push({ key: `${dte.getFullYear()}-${dte.getMonth()}`, label: format(dte, "MMM"), count: 0 });
    }
    for (const d of docs) {
      if (!d.createdAt) continue;
      const c = new Date(d.createdAt);
      const key = `${c.getFullYear()}-${c.getMonth()}`;
      const m = months.find((x) => x.key === key);
      if (m) m.count++;
    }
    return { avgTurnaroundHrs, completionRate, depositsCollected, months };
  }, [docs, stats.completed]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return docs.filter((d) => {
      if (statusFilter !== "all" && d.status !== statusFilter) return false;
      const hasDeposit = !!d.depositEnabled && (d.depositAmountCents ?? 0) > 0;
      if (depositFilter === "with" && !hasDeposit) return false;
      if (depositFilter === "due" && !(hasDeposit && !d.depositPaidAt)) return false;
      if (depositFilter === "paid" && !d.depositPaidAt) return false;
      if (q && !d.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [docs, search, statusFilter, depositFilter]);

  const hasActiveFilters = statusFilter !== "all" || depositFilter !== "all" || search.trim().length > 0;

  if (!currentUser) return null;

  const busy = isUploading || createMutation.isPending;

  const statCards = [
    { label: "Total", value: stats.total, icon: FileText },
    { label: "Draft", value: stats.draft, icon: PenLine },
    { label: "Out for signature", value: stats.sent, icon: Send },
    { label: "Completed", value: stats.completed, icon: CheckCircle2 },
  ];

  return (
    <CrmLayout currentUser={currentUser}>
      <div className="space-y-4">
        {/* Title + subheading · centered view switcher · action — all on one row */}
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:gap-4">
          <div className="min-w-0 shrink-0">
            <h1 className="font-display text-xl font-semibold tracking-tight text-foreground truncate" data-testid="text-esign-title">Signatures</h1>
            <p className="mt-0.5 text-sm text-muted-foreground">Upload a PDF, place fields, and send it for e-signature.</p>
          </div>
          <div className="mx-auto">
            <IndustrialTabs
              testidPrefix="esign-view"
              activeKey={view}
              onSelect={(k) => setView(k as typeof view)}
              tabs={[
                { key: "overview", label: "Overview" },
                { key: "list", label: "Documents" },
              ]}
            />
          </div>
          <Button onClick={() => setDialogOpen(true)} className="shrink-0" data-testid="button-new-document">
            <Plus className="mr-2 h-4 w-4" /> New Document
          </Button>
        </div>

        {/* Overview — section analytics */}
        {view === "overview" && (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {statCards.map((s) => (
                <StatCard key={s.label} label={s.label} value={s.value} icon={s.icon} />
              ))}
            </div>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
              <div className="rounded-[4px] border border-slate-300/70 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">Completion rate</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums text-slate-900" data-testid="esign-completion-rate">
                  {overviewStats.completionRate != null ? `${overviewStats.completionRate}%` : "—"}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-400">of sent documents get signed</p>
              </div>
              <div className="rounded-[4px] border border-slate-300/70 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">Avg. time to sign</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums text-slate-900" data-testid="esign-turnaround">
                  {overviewStats.avgTurnaroundHrs == null
                    ? "—"
                    : overviewStats.avgTurnaroundHrs < 48
                      ? `${Math.round(overviewStats.avgTurnaroundHrs)}h`
                      : `${(overviewStats.avgTurnaroundHrs / 24).toFixed(1)}d`}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-400">from send to final signature</p>
              </div>
              <div className="col-span-2 rounded-[4px] border border-slate-300/70 bg-white p-4 lg:col-span-1">
                <p className="text-xs font-medium text-slate-500">Deposits collected</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums text-slate-900" data-testid="esign-deposits">
                  {overviewStats.depositsCollected > 0
                    ? overviewStats.depositsCollected.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })
                    : "—"}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-400">paid after signing</p>
              </div>
            </div>
            <div className="rounded-[4px] border border-slate-300/70 bg-white p-4">
              <p className="mb-3 text-xs font-medium text-slate-500">Documents created — last 6 months</p>
              <div className="flex items-end gap-2" style={{ height: 80 }}>
                {(() => {
                  const max = Math.max(1, ...overviewStats.months.map((m) => m.count));
                  return overviewStats.months.map((m) => (
                    <div key={m.key} className="flex flex-1 flex-col items-center justify-end gap-1">
                      <span className="text-xs font-semibold tabular-nums text-slate-700">{m.count || ""}</span>
                      <div className="w-full rounded-[2px] bg-[#711419]" style={{ height: Math.max(3, (m.count / max) * 52), opacity: m.count ? 1 : 0.15 }} />
                      <span className="text-[10px] font-medium text-slate-400">{m.label}</span>
                    </div>
                  ));
                })()}
              </div>
            </div>
          </>
        )}

        {/* Status tabs left · search + filter right */}
        {view !== "overview" && docs.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <IndustrialTabs
              testidPrefix="esign-status"
              activeKey={statusFilter}
              onSelect={setStatusFilter}
              tabs={[
                { key: "all", label: "All", count: stats.total },
                { key: "draft", label: "Draft", count: stats.draft || null },
                { key: "sent", label: "Sent", count: stats.sent || null },
                { key: "completed", label: "Completed", count: stats.completed || null },
                { key: "voided", label: "Voided", count: stats.voided || null },
              ]}
            />
            <div className="flex shrink-0 items-center gap-2">
              {hasActiveFilters && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => { setStatusFilter("all"); setDepositFilter("all"); setSearch(""); }}
                  className="text-xs text-muted-foreground"
                  data-testid="button-reset-filters"
                >
                  Reset
                </Button>
              )}
              <div className="relative w-56">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  placeholder="Search documents…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="h-9 bg-white pl-9 text-sm focus-visible:ring-0 focus-visible:ring-offset-0 focus-visible:outline-none"
                  data-testid="input-search"
                />
              </div>
              <Select value={depositFilter} onValueChange={setDepositFilter}>
                <SelectTrigger
                  className={`relative h-9 w-9 shrink-0 justify-center bg-white p-0 [&>svg]:hidden ${
                    depositFilter !== "all"
                      ? "border-[#711419] text-[#711419]"
                      : "border-input text-slate-600 hover:text-foreground"
                  }`}
                  title="Filter by deposit"
                  data-testid="select-deposit-filter"
                >
                  <span className="flex items-center justify-center">
                    <Filter className="h-4 w-4" />
                  </span>
                  {depositFilter !== "all" && (
                    <span className="absolute -right-1 -top-1 h-2 w-2 rounded-[2px] bg-[#711419]" />
                  )}
                </SelectTrigger>
                <SelectContent className="bg-white">
                  <SelectItem value="all" className="text-xs focus:bg-[#711419]/10 focus:text-[#711419]">All deposits</SelectItem>
                  <SelectItem value="with" className="text-xs focus:bg-[#711419]/10 focus:text-[#711419]">With deposit</SelectItem>
                  <SelectItem value="due" className="text-xs focus:bg-[#711419]/10 focus:text-[#711419]">Deposit due</SelectItem>
                  <SelectItem value="paid" className="text-xs focus:bg-[#711419]/10 focus:text-[#711419]">Deposit paid</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        )}

        {/* Data — documents table */}
        {view === "overview" ? null : isLoading ? (
          <div className="space-y-3">
            {[1, 2, 3].map((i) => <Skeleton key={i} className="h-[72px] w-full rounded-lg" />)}
          </div>
        ) : docs.length === 0 ? (
          <SectionCard noBodyPadding>
            <EmptyState
              icon={PenLine}
              title="No documents yet"
              message="Create your first signature document to get started."
              action={
                <Button onClick={() => setDialogOpen(true)} data-testid="button-new-document-empty">
                  <Plus className="mr-2 h-4 w-4" /> New Document
                </Button>
              }
            />
          </SectionCard>
        ) : filtered.length === 0 ? (
          <SectionCard noBodyPadding>
            <EmptyState icon={FileText} title="No matches" message={search.trim() ? `No documents match "${search}".` : "No documents match these filters."} />
          </SectionCard>
        ) : (
          <SectionCard noBodyPadding className="overflow-hidden">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="font-semibold">Document</TableHead>
                    <TableHead className="font-semibold">Status</TableHead>
                    <TableHead className="font-semibold">Signed</TableHead>
                    <TableHead className="font-semibold">Deposit</TableHead>
                    <TableHead className="font-semibold text-right">Pages</TableHead>
                    <TableHead className="font-semibold">Created</TableHead>
                    <TableHead className="font-semibold text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((doc) => {
                    const pct = doc.recipientCount > 0 ? Math.round((doc.signedCount / doc.recipientCount) * 100) : 0;
                    return (
                      <TableRow
                        key={doc.id}
                        className="cursor-pointer transition-colors hover:bg-muted"
                        onClick={() => navigate(`/crm/esign/${doc.id}`)}
                        data-testid={`card-document-${doc.id}`}
                      >
                        <TableCell className="max-w-[320px]">
                          <span className="block truncate font-medium text-foreground" data-testid={`text-title-${doc.id}`}>{doc.title}</span>
                        </TableCell>
                        <TableCell>
                          <StatusDot pill={STATUS_STYLES[doc.status] || STATUS_STYLES.draft}>
                            {STATUS_LABELS[doc.status] || doc.status}
                          </StatusDot>
                        </TableCell>
                        <TableCell>
                          {doc.recipientCount > 0 ? (
                            <div className="flex items-center gap-2">
                              <span className="tabular-nums text-sm text-foreground">{doc.signedCount}/{doc.recipientCount}</span>
                              <div className="h-1.5 w-16 overflow-hidden rounded-full bg-muted">
                                <div
                                  className={`h-full rounded-full transition-all ${doc.status === "completed" ? "bg-emerald-500" : "bg-blue-500"}`}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          ) : (
                            <span className="text-sm text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {doc.depositEnabled && (doc.depositAmountCents ?? 0) > 0 ? (
                            <StatusDot
                              pill={doc.depositPaidAt
                                ? "bg-emerald-500/10 text-emerald-600 border-emerald-500/20 dark:text-emerald-300"
                                : "bg-amber-500/10 text-amber-600 border-amber-500/20 dark:text-amber-300"}
                              data-testid={`badge-deposit-${doc.id}`}
                            >
                              {doc.depositPaidAt
                                ? `Paid $${((doc.depositAmountCents ?? 0) / 100).toFixed(2)}`
                                : `Due $${((doc.depositAmountCents ?? 0) / 100).toFixed(2)}`}
                            </StatusDot>
                          ) : (
                            <span className="text-sm text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-sm text-muted-foreground">{doc.pageCount}</TableCell>
                        <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                          {doc.createdAt ? format(new Date(doc.createdAt), "MMM d, yyyy") : "—"}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            {doc.status === "sent" && (
                              <Button
                                variant="ghost" size="icon" className="shrink-0 text-muted-foreground hover:text-slate-900"
                                title="Copy signing link"
                                onClick={(e) => { e.stopPropagation(); copySigningLink(doc.id); }}
                                data-testid={`button-copy-link-${doc.id}`}
                              >
                                {copyingLinkId === doc.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
                              </Button>
                            )}
                            {doc.status === "completed" && doc.signedObjectPath && (
                              <Button
                                variant="ghost" size="icon" className="shrink-0 text-muted-foreground hover:text-slate-900"
                                title="Download signed PDF"
                                onClick={(e) => { e.stopPropagation(); window.open(doc.signedObjectPath!, "_blank"); }}
                                data-testid={`button-download-${doc.id}`}
                              >
                                <Download className="h-4 w-4" />
                              </Button>
                            )}
                            <Button
                              variant="ghost" size="icon" className="shrink-0 text-muted-foreground hover:text-slate-900"
                              title="Restore PDF — re-upload the original if this document won't load"
                              onClick={(e) => { e.stopPropagation(); setRestoreTargetId(doc.id); restoreInputRef.current?.click(); }}
                              data-testid={`button-restore-${doc.id}`}
                            >
                              <FileUp className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="ghost" size="icon" className="shrink-0 text-muted-foreground hover:text-red-600"
                              onClick={(e) => { e.stopPropagation(); setDeleteId(doc.id); }}
                              data-testid={`button-delete-${doc.id}`}
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </SectionCard>
        )}
      </div>

      <input ref={restoreInputRef} type="file" accept="application/pdf" className="hidden" onChange={handleRestorePick} data-testid="input-restore-pdf" />

      {/* New document dialog */}
      <Dialog open={dialogOpen} onOpenChange={(o) => { if (!busy) setDialogOpen(o); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New signature document</DialogTitle>
            <DialogDescription>Upload a PDF to prepare it for signing.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>PDF file</Label>
              <input ref={fileInputRef} type="file" accept="application/pdf" className="hidden" onChange={handleFilePick} data-testid="input-pdf-file" />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="mt-1.5 flex w-full flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-border py-6 text-center transition-colors hover:border-primary/50 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
              >
                <Upload className="h-6 w-6 text-muted-foreground" />
                <span className="text-sm font-medium text-foreground">
                  {pendingFile ? pendingFile.name : "Click to choose a PDF"}
                </span>
                <span className="text-xs text-muted-foreground">Max 25MB</span>
              </button>
            </div>
            <div>
              <Label htmlFor="doc-title">Title</Label>
              <Input id="doc-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Service Agreement" className="mt-1.5" data-testid="input-doc-title" />
            </div>
            <div>
              <Label htmlFor="doc-message">Message to signers (optional)</Label>
              <Textarea id="doc-message" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Please review and sign at your earliest convenience." className="mt-1.5" data-testid="input-doc-message" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={busy}>Cancel</Button>
            <Button onClick={() => createMutation.mutate()} disabled={busy || !pendingFile} data-testid="button-create-document">
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {isUploading ? "Uploading…" : "Create & Prepare"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!deleteId} onOpenChange={(o) => !o && setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this document?</AlertDialogTitle>
            <AlertDialogDescription>This permanently removes the document, its recipients, and fields. This cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-red-600 hover:bg-red-700" onClick={() => deleteId && deleteMutation.mutate(deleteId)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </CrmLayout>
  );
}
