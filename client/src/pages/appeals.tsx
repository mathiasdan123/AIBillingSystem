import { useState, useEffect, useRef } from "react";
import { useSearch } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { daysUntilDateOnly, formatDateOnly, todayDateInput } from "@/lib/dateOnly";
import {
  AlertCircle, CheckCircle, Clock, XCircle, DollarSign,
  FileText, TrendingUp, ArrowRight, RefreshCw, Loader2,
  Calendar, User, Send, Scale, ChevronRight, AlertTriangle,
  X, Plus, Upload, Download, Eye
} from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { TextToSpeech } from "@/components/TextToSpeech";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

interface Appeal {
  id: number;
  claimId: number;
  practiceId: number;
  appealLevel: string;
  status: string;
  denialCategory: string | null;
  deadlineDate: string | null;
  // Where the deadline came from (server-computed label), the denial date it
  // runs from, and the facts the biller entered at creation.
  deadlineBasis?: string;
  deadlineSource?: string | null;
  deadlinePolicyDays?: number | null;
  denialDate?: string | null;
  groundingInputs?: {
    urgentService?: boolean;
    retroAuthRequested?: boolean;
    retroAuthReference?: string | null;
    additionalGrounds?: string | null;
    denialDate?: string | null;
  } | null;
  // Why the letter is not ready to send. Empty = ready.
  readinessIssues?: string[];
  // How and when it was sent, where the biller recorded that.
  submission?: AppealSubmission | null;
  submittedDate: string | null;
  resolvedDate: string | null;
  appealedAmount: string | null;
  recoveredAmount: string | null;
  appealLetter: string | null;
  supportingDocs: any[];
  insurerResponse: string | null;
  notes: string | null;
  assignedTo: string | null;
  createdAt: string;
  claim?: {
    id: number;
    claimNumber: string;
    totalAmount: string;
    denialReason: string | null;
  };
  patientName?: string;
}

export interface AppealSubmission {
  method: string | null;
  sentDate: string;
  confirmationNumber: string | null;
  sentTo: string | null;
  note: string | null;
}

export const SUBMISSION_METHODS: Array<{ value: string; label: string; confirmationLabel: string }> = [
  { value: "portal", label: "Payer portal", confirmationLabel: "Portal reference number" },
  { value: "fax", label: "Fax", confirmationLabel: "Fax confirmation number" },
  { value: "mail", label: "Mail", confirmationLabel: "Tracking number (certified mail)" },
  { value: "email", label: "Email", confirmationLabel: "Confirmation or reference number" },
  { value: "phone", label: "Phone", confirmationLabel: "Call reference number" },
  { value: "other", label: "Other", confirmationLabel: "Confirmation or reference number" },
];

/** "Fax on Dec 3, 2026 · confirmation 12345" */
export function describeAppealSubmission(submission: AppealSubmission): string {
  const method = SUBMISSION_METHODS.find((m) => m.value === submission.method)?.label;
  const parts = [`${method ? `${method} on ` : ""}${formatDateOnly(submission.sentDate)}`];
  if (submission.confirmationNumber) parts.push(`confirmation ${submission.confirmationNumber}`);
  if (submission.sentTo) parts.push(`to ${submission.sentTo}`);
  return parts.join(" · ");
}

interface SendForm {
  method: string;
  sentDate: string;
  confirmationNumber: string;
  sentTo: string;
  note: string;
}
const emptySendForm = (): SendForm => ({ method: "", sentDate: todayDateInput(), confirmationNumber: "", sentTo: "", note: "" });

/** What the biller tells us at Create Appeal that no record can supply. */
interface CreateAppealForm {
  denialDate: string;
  urgentService: boolean;
  retroAuthRequested: boolean;
  retroAuthReference: string;
  additionalGrounds: string;
}
const emptyCreateForm = (): CreateAppealForm => ({
  denialDate: "",
  urgentService: false,
  retroAuthRequested: false,
  retroAuthReference: "",
  additionalGrounds: "",
});

interface DeniedClaim {
  id: number;
  claimNumber: string;
  patientId: number;
  totalAmount: string;
  denialReason: string | null;
  updatedAt: string;
  patientName?: string;
}

interface DashboardMetrics {
  totalDeniedAwaitingAppeal: number;
  appealsPendingSubmission: number;
  appealsPastDeadline: number;
  successRate: number;
  totalRecovered: number;
  last90DaysWon: number;
  last90DaysTotal: number;
}

export default function Appeals() {
  const { user, isAuthenticated, isLoading } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [selectedAppeal, setSelectedAppeal] = useState<Appeal | null>(null);
  const [selectedDeniedClaim, setSelectedDeniedClaim] = useState<DeniedClaim | null>(null);
  const [showDetailSheet, setShowDetailSheet] = useState(false);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [showResolveDialog, setShowResolveDialog] = useState(false);
  const [showSendDialog, setShowSendDialog] = useState(false);
  const [sendForm, setSendForm] = useState<SendForm>(emptySendForm());
  const [downloadingPacket, setDownloadingPacket] = useState(false);
  const [editedLetter, setEditedLetter] = useState("");
  const [editedNotes, setEditedNotes] = useState("");
  const [editedDeadline, setEditedDeadline] = useState("");
  const [createForm, setCreateForm] = useState<CreateAppealForm>(emptyCreateForm());
  const [resolveOutcome, setResolveOutcome] = useState<"won" | "lost" | "partial">("won");
  const [recoveredAmount, setRecoveredAmount] = useState("");
  const [insurerResponse, setInsurerResponse] = useState("");

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      toast({
        title: "Unauthorized",
        description: "You are logged out. Logging in again...",
        variant: "destructive",
      });
      setTimeout(() => {
        window.location.href = "/api/login";
      }, 500);
    }
  }, [isAuthenticated, isLoading, toast]);

  // Fetch dashboard metrics
  const { data: dashboard, isLoading: dashboardLoading } = useQuery<DashboardMetrics>({
    queryKey: ['/api/appeals/dashboard'],
    enabled: isAuthenticated,
    retry: false,
  });

  // Fetch denied claims awaiting appeal
  const { data: deniedClaims, isLoading: deniedLoading } = useQuery<DeniedClaim[]>({
    queryKey: ['/api/appeals/denied-claims'],
    enabled: isAuthenticated,
    retry: false,
  });

  // Fetch all appeals
  const { data: appeals, isLoading: appealsLoading } = useQuery<Appeal[]>({
    queryKey: ['/api/appeals'],
    enabled: isAuthenticated,
    retry: false,
  });

  // Deep link: Revenue at Risk's "Review appeal" sends /appeals?appealId=N.
  // Once appeals have loaded, open that appeal's drawer and scroll its card
  // into view (QA sweep 2026-11-18: the param was ignored, so the link only
  // landed on the board). Handled once per id so closing the drawer or
  // opening another appeal is not undone by a re-render; the board shows
  // every status in one of its two columns, so there is no filter to widen.
  const search = useSearch();
  const handledAppealIdRef = useRef<string | null>(null);
  useEffect(() => {
    const requested = new URLSearchParams(search).get("appealId");
    if (!requested || !appeals || handledAppealIdRef.current === requested) return;
    handledAppealIdRef.current = requested;
    const appeal = appeals.find((a) => String(a.id) === requested);
    if (!appeal) {
      toast({
        title: "Appeal not found",
        description: `No appeal #${requested} in this practice.`,
        variant: "destructive",
      });
      return;
    }
    setSelectedAppeal(appeal);
    setEditedLetter(appeal.appealLetter || "");
    setEditedNotes(appeal.notes || "");
    setShowDetailSheet(true);
    // The card is rendered on the next paint; scrolling is best-effort.
    setTimeout(() => {
      document
        .querySelector(`[data-appeal-id="${appeal.id}"]`)
        ?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }, 0);
  }, [search, appeals, toast]);

  // Create appeal mutation
  const createAppealMutation = useMutation({
    mutationFn: async ({ claimId, form }: { claimId: number; form: CreateAppealForm }) => {
      // The letter may only assert urgency, a retro-auth request or extra
      // grounds because the biller said so here; the server records them
      // with the appeal and the generator reads them from there.
      const response = await apiRequest("POST", "/api/appeals", {
        claimId,
        denialDate: form.denialDate || undefined,
        urgentService: form.urgentService,
        retroAuthRequested: form.retroAuthRequested,
        retroAuthReference: form.retroAuthRequested ? form.retroAuthReference || undefined : undefined,
        additionalGrounds: form.additionalGrounds || undefined,
      });
      return response.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ['/api/appeals'] });
      queryClient.invalidateQueries({ queryKey: ['/api/appeals/denied-claims'] });
      queryClient.invalidateQueries({ queryKey: ['/api/appeals/dashboard'] });
      const issues: string[] = Array.isArray(data?.appeal?.readinessIssues) ? data.appeal.readinessIssues : [];
      toast({
        title: "Appeal Created",
        description: issues.length === 0
          ? "The appeal letter is ready for your review"
          : `Draft saved — ${issues.length} item${issues.length === 1 ? "" : "s"} to resolve before it is ready to send`,
      });
      setShowCreateDialog(false);
      setSelectedDeniedClaim(null);
      setCreateForm(emptyCreateForm());
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to create appeal",
        variant: "destructive",
      });
    },
  });

  // Update appeal mutation
  const updateAppealMutation = useMutation({
    mutationFn: async ({ id, updates }: { id: number; updates: any }) => {
      const response = await apiRequest("PATCH", `/api/appeals/${id}`, updates);
      return response.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ['/api/appeals'] });
      // Keep the open drawer in step with what the server now holds
      // (readiness issues, deadline basis), not the list row it was opened from.
      if (data && typeof data === "object" && "id" in data) {
        setSelectedAppeal((prev) => (prev && prev.id === data.id ? { ...prev, ...data } : prev));
      }
      toast({
        title: "Appeal Updated",
        description: "Changes saved successfully",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update appeal",
        variant: "destructive",
      });
    },
  });

  // Submit appeal mutation
  const submitAppealMutation = useMutation({
    mutationFn: async ({ id, form }: { id: number; form: SendForm }) => {
      const response = await apiRequest("POST", `/api/appeals/${id}/submit`, {
        method: form.method || undefined,
        sentDate: form.sentDate || undefined,
        confirmationNumber: form.confirmationNumber.trim() || undefined,
        sentTo: form.sentTo.trim() || undefined,
        note: form.note.trim() || undefined,
      });
      return response.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ['/api/appeals'] });
      queryClient.invalidateQueries({ queryKey: ['/api/appeals/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['/api/disputes/queue'] });
      toast({
        title: "Appeal Submitted",
        description: data?.message || "Appeal marked as submitted to payer",
      });
      setShowSendDialog(false);
      setShowDetailSheet(false);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to submit appeal",
        variant: "destructive",
      });
    },
  });

  // The appeal as one PDF: letter, claim summary, remittance lines, enclosures.
  const downloadPacket = async (appeal: Appeal) => {
    setDownloadingPacket(true);
    try {
      const res = await fetch(`/api/appeals/${appeal.id}/packet.pdf`, { credentials: "include" });
      if (!res.ok) throw new Error("The packet could not be built");
      const named = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = named?.[1] || `appeal-${appeal.id}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      if (res.headers.get("X-Appeal-Packet-Ready") === "false") {
        toast({
          title: "Draft packet downloaded",
          description: "This appeal is not ready to send. Every page is marked DRAFT and the first page lists what is open.",
        });
      }
    } catch (error: any) {
      toast({ title: "Error", description: error?.message || "The packet could not be built", variant: "destructive" });
    } finally {
      setDownloadingPacket(false);
    }
  };

  // Resolve appeal mutation
  const resolveAppealMutation = useMutation({
    mutationFn: async ({ id, outcome, recoveredAmount, insurerResponse }: {
      id: number;
      outcome: string;
      recoveredAmount?: string;
      insurerResponse?: string;
    }) => {
      const response = await apiRequest("POST", `/api/appeals/${id}/resolve`, {
        outcome,
        recoveredAmount,
        insurerResponse,
      });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/appeals'] });
      queryClient.invalidateQueries({ queryKey: ['/api/appeals/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['/api/claims'] });
      toast({
        title: "Appeal Resolved",
        description: "Outcome recorded successfully",
      });
      setShowResolveDialog(false);
      setShowDetailSheet(false);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to resolve appeal",
        variant: "destructive",
      });
    },
  });

  // Escalate appeal mutation
  const escalateAppealMutation = useMutation({
    mutationFn: async (id: number) => {
      const response = await apiRequest("POST", `/api/appeals/${id}/escalate`);
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/appeals'] });
      queryClient.invalidateQueries({ queryKey: ['/api/appeals/dashboard'] });
      toast({
        title: "Appeal Escalated",
        description: "New appeal created at next level",
      });
      setShowDetailSheet(false);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to escalate appeal",
        variant: "destructive",
      });
    },
  });

  // Regenerate letter mutation
  const regenerateLetterMutation = useMutation({
    mutationFn: async (id: number) => {
      const response = await apiRequest("POST", `/api/appeals/${id}/regenerate-letter`);
      return response.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/appeals'] });
      setEditedLetter(data.appeal.appealLetter || "");
      toast({
        title: "Letter Regenerated",
        description: "AI has created a new appeal letter",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to regenerate letter",
        variant: "destructive",
      });
    },
  });

  // Group appeals by status for Kanban columns
  const inProgressAppeals = appeals?.filter(a =>
    ['draft', 'ready', 'submitted', 'in_review'].includes(a.status)
  ) || [];
  const resolvedAppeals = appeals?.filter(a =>
    ['won', 'lost', 'partial'].includes(a.status)
  ) || [];

  // Calculate days until deadline. deadlineDate is a date-only column:
  // compared day-to-day, never via new Date(str) (UTC midnight), which
  // rendered 2027-01-17 as Jan 16 and miscounted the days (QA 2026-11-18).
  const getDaysUntilDeadline = (deadline: string | null) => daysUntilDateOnly(deadline);

  // Get urgency color based on deadline
  const getUrgencyColor = (deadline: string | null) => {
    const days = getDaysUntilDeadline(deadline);
    if (days === null) return "bg-gray-100";
    if (days < 0) return "bg-red-100 border-red-300";
    if (days <= 7) return "bg-red-50 border-red-200";
    if (days <= 30) return "bg-yellow-50 border-yellow-200";
    return "bg-white";
  };

  // Get status badge variant
  const getStatusBadge = (status: string, readinessIssues?: string[]) => {
    switch (status) {
      case 'draft':
        // A draft that the server has checked and found wanting says so;
        // "Ready" is only ever set after that check passes.
        return readinessIssues && readinessIssues.length > 0
          ? <Badge variant="secondary" data-testid="badge-draft-needs-review"><AlertTriangle className="w-3 h-3 mr-1" />Draft — needs review</Badge>
          : <Badge variant="secondary"><FileText className="w-3 h-3 mr-1" />Draft</Badge>;
      case 'ready': return <Badge variant="default" className="bg-blue-500"><CheckCircle className="w-3 h-3 mr-1" />Ready</Badge>;
      case 'submitted': return <Badge variant="default" className="bg-purple-500"><Send className="w-3 h-3 mr-1" />Submitted</Badge>;
      case 'in_review': return <Badge variant="default" className="bg-orange-500"><Clock className="w-3 h-3 mr-1" />In Review</Badge>;
      case 'won': return <Badge variant="default" className="bg-green-500"><CheckCircle className="w-3 h-3 mr-1" />Won</Badge>;
      case 'lost': return <Badge variant="destructive"><XCircle className="w-3 h-3 mr-1" />Lost</Badge>;
      case 'partial': return <Badge variant="default" className="bg-yellow-500"><Scale className="w-3 h-3 mr-1" />Partial</Badge>;
      default: return <Badge variant="outline">{status}</Badge>;
    }
  };

  const handleOpenDetail = (appeal: Appeal) => {
    setSelectedAppeal(appeal);
    setEditedLetter(appeal.appealLetter || "");
    setEditedNotes(appeal.notes || "");
    setEditedDeadline(appeal.deadlineDate ? appeal.deadlineDate.slice(0, 10) : "");
    setShowDetailSheet(true);
  };

  const handleSaveChanges = () => {
    if (!selectedAppeal) return;
    updateAppealMutation.mutate({
      id: selectedAppeal.id,
      updates: {
        appealLetter: editedLetter,
        notes: editedNotes,
      },
    });
  };

  const handleResolve = () => {
    if (!selectedAppeal) return;
    resolveAppealMutation.mutate({
      id: selectedAppeal.id,
      outcome: resolveOutcome,
      recoveredAmount: recoveredAmount || undefined,
      insurerResponse: insurerResponse || undefined,
    });
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-screen">
        <Loader2 className="w-8 h-8 animate-spin" />
      </div>
    );
  }

  return (
    <div className="p-6 min-h-screen bg-slate-50">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <div className="mb-6">
          <h1 className="text-2xl font-bold text-slate-900">Appeals Management</h1>
          <p className="text-slate-600">Track and manage denied claims and appeals</p>
        </div>

        {/* Dashboard Metrics */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mb-6">
          <Card>
            <CardContent className="pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs text-slate-500 uppercase">Denied $ Awaiting</p>
                  <p className="text-xl font-bold text-red-600">
                    ${dashboard?.totalDeniedAwaitingAppeal?.toLocaleString() || 0}
                  </p>
                </div>
                <DollarSign className="w-8 h-8 text-red-200" />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs text-slate-500 uppercase">Pending Submit</p>
                  <p className="text-xl font-bold text-blue-600">
                    {dashboard?.appealsPendingSubmission || 0}
                  </p>
                </div>
                <FileText className="w-8 h-8 text-blue-200" />
              </div>
            </CardContent>
          </Card>

          <Card className={dashboard?.appealsPastDeadline ? "border-red-200 bg-red-50" : ""}>
            <CardContent className="pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs text-slate-500 uppercase">Past Deadline</p>
                  <p className={`text-xl font-bold ${dashboard?.appealsPastDeadline ? "text-red-600" : "text-slate-600"}`}>
                    {dashboard?.appealsPastDeadline || 0}
                  </p>
                </div>
                <AlertTriangle className={`w-8 h-8 ${dashboard?.appealsPastDeadline ? "text-red-300" : "text-slate-200"}`} />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs text-slate-500 uppercase">Success Rate (90d)</p>
                  <p className="text-xl font-bold text-green-600">
                    {dashboard?.successRate?.toFixed(1) || 0}%
                  </p>
                </div>
                <TrendingUp className="w-8 h-8 text-green-200" />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs text-slate-500 uppercase">$ Recovered</p>
                  <p className="text-xl font-bold text-green-600">
                    ${dashboard?.totalRecovered?.toLocaleString() || 0}
                  </p>
                </div>
                <CheckCircle className="w-8 h-8 text-green-200" />
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Kanban Board */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Column 1: Denied Claims */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-slate-700 flex items-center gap-2">
                <XCircle className="w-5 h-5 text-red-500" />
                Denied Claims
                <Badge variant="secondary">{deniedClaims?.length || 0}</Badge>
              </h2>
            </div>
            <div className="space-y-3 max-h-[calc(100vh-350px)] overflow-y-auto">
              {deniedLoading ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
                </div>
              ) : deniedClaims?.length === 0 ? (
                <Card className="bg-slate-50 border-dashed">
                  <CardContent className="py-8 text-center text-slate-500">
                    No denied claims awaiting appeal
                  </CardContent>
                </Card>
              ) : (
                deniedClaims?.map((claim) => (
                  <Card
                    key={claim.id}
                    className="cursor-pointer hover:shadow-md transition-shadow border-l-4 border-l-red-400"
                  >
                    <CardContent className="p-4">
                      <div className="flex justify-between items-start mb-2">
                        <div>
                          <p className="font-medium text-slate-900">{claim.patientName}</p>
                          <p className="text-sm text-slate-500">#{claim.claimNumber}</p>
                        </div>
                        <span className="text-lg font-bold text-red-600">
                          ${parseFloat(claim.totalAmount).toLocaleString()}
                        </span>
                      </div>
                      <p className="text-sm text-slate-600 mb-3 line-clamp-2">
                        {claim.denialReason || "No reason provided"}
                      </p>
                      <Button
                        size="sm"
                        className="w-full"
                        onClick={() => {
                          setSelectedDeniedClaim(claim);
                          setShowCreateDialog(true);
                        }}
                      >
                        <Plus className="w-4 h-4 mr-1" />
                        Create Appeal
                      </Button>
                    </CardContent>
                  </Card>
                ))
              )}
            </div>
          </div>

          {/* Column 2: Appeals In Progress */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-slate-700 flex items-center gap-2">
                <Clock className="w-5 h-5 text-blue-500" />
                In Progress
                <Badge variant="secondary">{inProgressAppeals.length}</Badge>
              </h2>
            </div>
            <div className="space-y-3 max-h-[calc(100vh-350px)] overflow-y-auto">
              {appealsLoading ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
                </div>
              ) : inProgressAppeals.length === 0 ? (
                <Card className="bg-slate-50 border-dashed">
                  <CardContent className="py-8 text-center text-slate-500">
                    No appeals in progress
                  </CardContent>
                </Card>
              ) : (
                inProgressAppeals.map((appeal) => {
                  const days = getDaysUntilDeadline(appeal.deadlineDate);
                  return (
                    <Card
                      key={appeal.id}
                      className={`cursor-pointer hover:shadow-md transition-shadow border ${getUrgencyColor(appeal.deadlineDate)}`}
                      onClick={() => handleOpenDetail(appeal)}
                      data-appeal-id={appeal.id}
                      data-testid={`appeal-card-${appeal.id}`}
                    >
                      <CardContent className="p-4">
                        <div className="flex justify-between items-start mb-2">
                          <div>
                            <p className="font-medium text-slate-900">{appeal.patientName}</p>
                            <p className="text-sm text-slate-500">#{appeal.claim?.claimNumber}</p>
                          </div>
                          {getStatusBadge(appeal.status, appeal.readinessIssues)}
                        </div>
                        <div className="flex justify-between items-center mb-2">
                          <span className="text-lg font-bold text-slate-700">
                            ${parseFloat(appeal.appealedAmount || "0").toLocaleString()}
                          </span>
                          <Badge variant="outline" className="text-xs">
                            {appeal.appealLevel.replace('_', ' ')}
                          </Badge>
                        </div>
                        {days !== null && (
                          <div className={`flex items-center gap-1 text-sm ${
                            days < 0 ? "text-red-600 font-medium" :
                            days <= 7 ? "text-red-500" :
                            days <= 30 ? "text-yellow-600" : "text-slate-500"
                          }`}>
                            <Calendar className="w-3 h-3" />
                            {days < 0 ? `${Math.abs(days)} days overdue` :
                             days === 0 ? "Due today" :
                             `${days} days left`}
                          </div>
                        )}
                        {appeal.denialCategory && (
                          <p className="text-xs text-slate-500 mt-1">
                            Category: {appeal.denialCategory.replace('_', ' ')}
                          </p>
                        )}
                      </CardContent>
                    </Card>
                  );
                })
              )}
            </div>
          </div>

          {/* Column 3: Resolved */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-slate-700 flex items-center gap-2">
                <CheckCircle className="w-5 h-5 text-green-500" />
                Resolved
                <Badge variant="secondary">{resolvedAppeals.length}</Badge>
              </h2>
            </div>
            <div className="space-y-3 max-h-[calc(100vh-350px)] overflow-y-auto">
              {appealsLoading ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
                </div>
              ) : resolvedAppeals.length === 0 ? (
                <Card className="bg-slate-50 border-dashed">
                  <CardContent className="py-8 text-center text-slate-500">
                    No resolved appeals
                  </CardContent>
                </Card>
              ) : (
                resolvedAppeals.map((appeal) => (
                  <Card
                    key={appeal.id}
                    className={`cursor-pointer hover:shadow-md transition-shadow border-l-4 ${
                      appeal.status === 'won' ? 'border-l-green-400' :
                      appeal.status === 'partial' ? 'border-l-yellow-400' : 'border-l-red-400'
                    }`}
                    onClick={() => handleOpenDetail(appeal)}
                    data-appeal-id={appeal.id}
                    data-testid={`appeal-card-${appeal.id}`}
                  >
                    <CardContent className="p-4">
                      <div className="flex justify-between items-start mb-2">
                        <div>
                          <p className="font-medium text-slate-900">{appeal.patientName}</p>
                          <p className="text-sm text-slate-500">#{appeal.claim?.claimNumber}</p>
                        </div>
                        {getStatusBadge(appeal.status)}
                      </div>
                      <div className="flex justify-between items-center">
                        <div>
                          <p className="text-sm text-slate-500">Appealed</p>
                          <p className="font-medium">${parseFloat(appeal.appealedAmount || "0").toLocaleString()}</p>
                        </div>
                        <ArrowRight className="w-4 h-4 text-slate-400" />
                        <div>
                          <p className="text-sm text-slate-500">Recovered</p>
                          <p className={`font-medium ${
                            appeal.status === 'won' ? 'text-green-600' :
                            appeal.status === 'partial' ? 'text-yellow-600' : 'text-slate-400'
                          }`}>
                            ${parseFloat(appeal.recoveredAmount || "0").toLocaleString()}
                          </p>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Create Appeal Dialog */}
        <Dialog open={showCreateDialog} onOpenChange={setShowCreateDialog}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Create Appeal</DialogTitle>
              <DialogDescription>
                A draft letter is built from the records on file for this patient. It only states
                what those records and the fields below support; you review and edit it before sending.
              </DialogDescription>
            </DialogHeader>
            {selectedDeniedClaim && (
              <div className="space-y-4">
                <div className="bg-slate-50 p-4 rounded-lg">
                  <div className="flex justify-between mb-2">
                    <span className="text-slate-600">Patient</span>
                    <span className="font-medium">{selectedDeniedClaim.patientName}</span>
                  </div>
                  <div className="flex justify-between mb-2">
                    <span className="text-slate-600">Claim #</span>
                    <span className="font-medium">{selectedDeniedClaim.claimNumber}</span>
                  </div>
                  <div className="flex justify-between mb-2">
                    <span className="text-slate-600">Amount</span>
                    <span className="font-medium text-red-600">
                      ${parseFloat(selectedDeniedClaim.totalAmount).toLocaleString()}
                    </span>
                  </div>
                  <div className="mt-3 pt-3 border-t">
                    <p className="text-sm text-slate-600">Denial Reason:</p>
                    <p className="text-sm mt-1">{selectedDeniedClaim.denialReason || "No reason provided"}</p>
                  </div>
                </div>

                {/* Facts no record can supply. Each one unlocks a sentence in the
                    letter; left blank, the letter says nothing about it. */}
                <div className="space-y-3">
                  <div>
                    <Label htmlFor="appeal-denial-date">Denial date (from the EOB / remittance)</Label>
                    <Input
                      id="appeal-denial-date"
                      type="date"
                      value={createForm.denialDate}
                      onChange={(e) => setCreateForm({ ...createForm, denialDate: e.target.value })}
                      data-testid="input-appeal-denial-date"
                    />
                    <p className="text-xs text-muted-foreground mt-1">
                      The filing deadline is counted from this date. Without it the deadline is an estimate.
                    </p>
                  </div>
                  <div className="flex items-start gap-2">
                    <Checkbox
                      id="appeal-urgent"
                      checked={createForm.urgentService}
                      onCheckedChange={(v) => setCreateForm({ ...createForm, urgentService: v === true })}
                      data-testid="checkbox-appeal-urgent"
                    />
                    <Label htmlFor="appeal-urgent" className="font-normal leading-tight">
                      The service was urgent and could not wait for prior authorization
                    </Label>
                  </div>
                  <div className="flex items-start gap-2">
                    <Checkbox
                      id="appeal-retro-auth"
                      checked={createForm.retroAuthRequested}
                      onCheckedChange={(v) => setCreateForm({ ...createForm, retroAuthRequested: v === true })}
                      data-testid="checkbox-appeal-retro-auth"
                    />
                    <Label htmlFor="appeal-retro-auth" className="font-normal leading-tight">
                      A retroactive authorization request has been submitted to the payer
                    </Label>
                  </div>
                  {createForm.retroAuthRequested && (
                    <Input
                      placeholder="Retro-auth reference / confirmation number (optional)"
                      value={createForm.retroAuthReference}
                      onChange={(e) => setCreateForm({ ...createForm, retroAuthReference: e.target.value })}
                      data-testid="input-appeal-retro-auth-ref"
                    />
                  )}
                  <div>
                    <Label htmlFor="appeal-additional-grounds">Additional grounds (optional, included verbatim)</Label>
                    <Textarea
                      id="appeal-additional-grounds"
                      rows={2}
                      value={createForm.additionalGrounds}
                      onChange={(e) => setCreateForm({ ...createForm, additionalGrounds: e.target.value })}
                      placeholder="e.g. Payer confirmed by phone on 11/10 that no authorization was required for this code."
                      data-testid="textarea-appeal-additional-grounds"
                    />
                  </div>
                </div>
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowCreateDialog(false)}>
                Cancel
              </Button>
              <Button
                onClick={() => selectedDeniedClaim && createAppealMutation.mutate({ claimId: selectedDeniedClaim.id, form: createForm })}
                disabled={createAppealMutation.isPending}
              >
                {createAppealMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Create Appeal
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Resolve Appeal Dialog */}
        <Dialog open={showResolveDialog} onOpenChange={setShowResolveDialog}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Resolve Appeal</DialogTitle>
              <DialogDescription>
                Record the outcome of this appeal
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div>
                <Label>Outcome</Label>
                <Select value={resolveOutcome} onValueChange={(v: any) => setResolveOutcome(v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="won">Won - Full Payment</SelectItem>
                    <SelectItem value="partial">Partial - Partial Payment</SelectItem>
                    <SelectItem value="lost">Lost - Denied Again</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {(resolveOutcome === 'won' || resolveOutcome === 'partial') && (
                <div>
                  <Label>Recovered Amount</Label>
                  <Input
                    type="number"
                    placeholder="0.00"
                    value={recoveredAmount}
                    onChange={(e) => setRecoveredAmount(e.target.value)}
                  />
                </div>
              )}
              <div>
                <Label>Insurer Response (Optional)</Label>
                <Textarea
                  placeholder="Notes from the insurance company..."
                  value={insurerResponse}
                  onChange={(e) => setInsurerResponse(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowResolveDialog(false)}>
                Cancel
              </Button>
              <Button
                onClick={handleResolve}
                disabled={resolveAppealMutation.isPending}
              >
                {resolveAppealMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Record Outcome
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* How the appeal was sent */}
        <Dialog open={showSendDialog} onOpenChange={setShowSendDialog}>
          <DialogContent data-testid="dialog-send-appeal">
            <DialogHeader>
              <DialogTitle>Record that this appeal was sent</DialogTitle>
              <DialogDescription>
                This does not send anything. Send the packet to the payer yourself, then record how it went out.
                If the payer later says it never arrived, this is your proof.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              {selectedAppeal && (selectedAppeal.readinessIssues?.length ?? 0) > 0 && (
                <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" data-testid="send-not-ready-warning">
                  <p className="font-medium">This letter is not marked ready.</p>
                  <p>
                    {selectedAppeal.readinessIssues!.length} {selectedAppeal.readinessIssues!.length === 1 ? "item is" : "items are"} still open.
                    Only record it as sent if it really went to the payer.
                  </p>
                </div>
              )}
              <div>
                <Label id="send-method-label">How was it sent?</Label>
                <div className="mt-1 flex flex-wrap gap-2" role="group" aria-labelledby="send-method-label">
                  {SUBMISSION_METHODS.map((m) => (
                    <Button
                      key={m.value}
                      type="button"
                      size="sm"
                      variant={sendForm.method === m.value ? "default" : "outline"}
                      aria-pressed={sendForm.method === m.value}
                      onClick={() => setSendForm((f) => ({ ...f, method: m.value }))}
                      data-testid={`send-method-${m.value}`}
                    >
                      {m.label}
                    </Button>
                  ))}
                </div>
              </div>
              <div>
                <Label htmlFor="send-date">Date sent</Label>
                <Input
                  id="send-date"
                  type="date"
                  max={todayDateInput()}
                  value={sendForm.sentDate}
                  onChange={(e) => setSendForm((f) => ({ ...f, sentDate: e.target.value }))}
                  data-testid="input-send-date"
                />
              </div>
              <div>
                <Label htmlFor="send-confirmation">
                  {SUBMISSION_METHODS.find((m) => m.value === sendForm.method)?.confirmationLabel || "Confirmation or reference number"} (optional)
                </Label>
                <Input
                  id="send-confirmation"
                  maxLength={100}
                  value={sendForm.confirmationNumber}
                  onChange={(e) => setSendForm((f) => ({ ...f, confirmationNumber: e.target.value }))}
                  data-testid="input-send-confirmation"
                />
              </div>
              <div>
                <Label htmlFor="send-to">Where it was sent (optional)</Label>
                <Input
                  id="send-to"
                  maxLength={200}
                  placeholder="Fax number, address or portal"
                  value={sendForm.sentTo}
                  onChange={(e) => setSendForm((f) => ({ ...f, sentTo: e.target.value }))}
                  data-testid="input-send-to"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                A task to check for the payer's answer will be added to the work queue, due 30 days after the date sent.
              </p>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowSendDialog(false)}>
                Cancel
              </Button>
              <Button
                onClick={() => selectedAppeal && submitAppealMutation.mutate({ id: selectedAppeal.id, form: sendForm })}
                disabled={submitAppealMutation.isPending || !sendForm.method || !sendForm.sentDate || sendForm.sentDate > todayDateInput()}
                data-testid="button-confirm-sent"
              >
                {submitAppealMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Record as sent
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Appeal Detail Sheet */}
        <Sheet open={showDetailSheet} onOpenChange={setShowDetailSheet}>
          <SheetContent className="w-full sm:max-w-2xl overflow-y-auto">
            <SheetHeader>
              <SheetTitle className="flex items-center justify-between">
                Appeal Details
                {selectedAppeal && getStatusBadge(selectedAppeal.status, selectedAppeal.readinessIssues)}
              </SheetTitle>
              <SheetDescription>
                {selectedAppeal?.claim?.claimNumber} - {selectedAppeal?.patientName}
              </SheetDescription>
            </SheetHeader>

            {selectedAppeal && (
              <div className="mt-6 space-y-6">
                {/* Claim Info */}
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Claim Information</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span className="text-slate-600">Amount</span>
                      <span className="font-medium">
                        ${parseFloat(selectedAppeal.appealedAmount || "0").toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600">Appeal Level</span>
                      <Badge variant="outline">{selectedAppeal.appealLevel.replace('_', ' ')}</Badge>
                    </div>
                    {selectedAppeal.denialDate && (
                      <div className="flex justify-between">
                        <span className="text-slate-600">Denial date</span>
                        <span data-testid="text-appeal-denial-date">{formatDateOnly(selectedAppeal.denialDate)}</span>
                      </div>
                    )}
                    <div className="flex justify-between items-start gap-3">
                      <span className="text-slate-600 pt-1.5">Filing deadline</span>
                      <div className="text-right space-y-1">
                        {/* Date-only value: formatted from its parts so 2027-01-17
                            reads Jan 17 in every zone. Editable; a manual date is
                            recorded as such on the server. */}
                        <div className="flex items-center justify-end gap-2">
                          <span
                            className={(getDaysUntilDeadline(selectedAppeal.deadlineDate) ?? 99) < 7 ? "text-red-600 font-medium" : ""}
                            data-testid="text-appeal-deadline"
                          >
                            {formatDateOnly(selectedAppeal.deadlineDate, undefined, "Not set")}
                          </span>
                          {!['won', 'lost', 'partial'].includes(selectedAppeal.status) && (
                            <>
                              <Input
                                type="date"
                                className="h-7 w-[150px] text-xs"
                                value={editedDeadline}
                                onChange={(e) => setEditedDeadline(e.target.value)}
                                aria-label="Edit filing deadline"
                                data-testid="input-appeal-deadline"
                              />
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs"
                                disabled={!editedDeadline || editedDeadline === (selectedAppeal.deadlineDate || "").slice(0, 10) || updateAppealMutation.isPending}
                                onClick={() => updateAppealMutation.mutate({ id: selectedAppeal.id, updates: { deadlineDate: editedDeadline } })}
                                data-testid="button-save-deadline"
                              >
                                Save date
                              </Button>
                            </>
                          )}
                        </div>
                        {selectedAppeal.deadlineBasis && (
                          <p className="text-xs text-muted-foreground" data-testid="text-appeal-deadline-basis">
                            {selectedAppeal.deadlineBasis}
                          </p>
                        )}
                      </div>
                    </div>
                    {selectedAppeal.submission && (
                      <div className="flex justify-between gap-3" data-testid="text-appeal-sent">
                        <span className="text-slate-600">Sent</span>
                        <span className="text-right">{describeAppealSubmission(selectedAppeal.submission)}</span>
                      </div>
                    )}
                    <div className="pt-2 border-t">
                      <p className="text-slate-600 mb-1">Denial Reason:</p>
                      <p>{selectedAppeal.claim?.denialReason || "Not specified"}</p>
                    </div>
                  </CardContent>
                </Card>

                {/* Readiness: the server's list of what still blocks "Ready".
                    Placeholders in the letter, missing letterhead, no clinical
                    records on file, an assertion nothing on record supports. */}
                {Array.isArray(selectedAppeal.readinessIssues) && selectedAppeal.readinessIssues.length > 0 &&
                  !['won', 'lost', 'partial', 'submitted', 'in_review'].includes(selectedAppeal.status) && (
                  <Card className="border-amber-300 bg-amber-50" data-testid="card-readiness-issues">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm flex items-center gap-2 text-amber-900">
                        <AlertTriangle className="w-4 h-4" />
                        Before this can be marked ready
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <ul className="list-disc pl-5 space-y-1 text-sm text-amber-900">
                        {selectedAppeal.readinessIssues.map((issue, i) => (
                          <li key={i}>{issue}</li>
                        ))}
                      </ul>
                      <p className="text-xs text-amber-800 mt-2">
                        Fix these in the letter or the patient record, save, and the check runs again.
                      </p>
                    </CardContent>
                  </Card>
                )}

                {/* Appeal Letter */}
                <Card>
                  <CardHeader className="pb-2">
                    <div className="flex justify-between items-center">
                      <div className="flex items-center gap-2">
                        <CardTitle className="text-sm">Appeal Letter</CardTitle>
                        {editedLetter && (
                          <TextToSpeech
                            text={editedLetter}
                            label="Listen"
                            size="sm"
                          />
                        )}
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => regenerateLetterMutation.mutate(selectedAppeal.id)}
                        disabled={regenerateLetterMutation.isPending}
                        aria-label="Regenerate appeal letter"
                      >
                        {regenerateLetterMutation.isPending ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <RefreshCw className="w-4 h-4" />
                        )}
                        <span className="ml-1">Regenerate</span>
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent>
                    <Textarea
                      className="min-h-[300px] font-mono text-sm"
                      value={editedLetter}
                      onChange={(e) => setEditedLetter(e.target.value)}
                      placeholder="Appeal letter will be generated..."
                      disabled={['won', 'lost', 'partial'].includes(selectedAppeal.status)}
                    />
                  </CardContent>
                </Card>

                {/* Notes */}
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Notes</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <Textarea
                      value={editedNotes}
                      onChange={(e) => setEditedNotes(e.target.value)}
                      placeholder="Add internal notes..."
                      rows={3}
                    />
                  </CardContent>
                </Card>

                {/* Action Buttons */}
                {!['won', 'lost', 'partial'].includes(selectedAppeal.status) && (
                  <div className="space-y-3">
                    <Button
                      className="w-full"
                      onClick={handleSaveChanges}
                      disabled={updateAppealMutation.isPending}
                    >
                      {updateAppealMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                      Save Changes
                    </Button>

                    {selectedAppeal.status === 'draft' && selectedAppeal.appealLetter && (
                      <Button
                        variant="outline"
                        className="w-full"
                        onClick={() => {
                          // Send the edited letter with the status change so the
                          // server validates what the biller actually has on
                          // screen, not a stale stored copy.
                          updateAppealMutation.mutate({
                            id: selectedAppeal.id,
                            updates: { status: 'ready', appealLetter: editedLetter, notes: editedNotes },
                          });
                        }}
                        data-testid="button-mark-ready"
                      >
                        <CheckCircle className="w-4 h-4 mr-2" />
                        Mark Ready for Submission
                      </Button>
                    )}

                    {selectedAppeal.appealLetter && (
                      <div className="space-y-1">
                        <Button
                          variant="outline"
                          className="w-full"
                          onClick={() => downloadPacket(selectedAppeal)}
                          disabled={downloadingPacket || editedLetter !== (selectedAppeal.appealLetter || "")}
                          data-testid="button-download-packet"
                        >
                          {downloadingPacket ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Download className="w-4 h-4 mr-2" />}
                          Download packet (PDF)
                        </Button>
                        <p className="text-xs text-muted-foreground" data-testid="text-packet-hint">
                          {editedLetter !== (selectedAppeal.appealLetter || "")
                            ? "Save your changes first so the packet carries them."
                            : "The letter, a claim summary, the payer's remittance lines and the list of enclosures, in one file."}
                        </p>
                      </div>
                    )}

                    {(selectedAppeal.status === 'ready' || selectedAppeal.status === 'draft') && (
                      <Button
                        variant="default"
                        className="w-full bg-purple-600 hover:bg-purple-700"
                        onClick={() => {
                          setSendForm(emptySendForm());
                          setShowSendDialog(true);
                        }}
                        disabled={submitAppealMutation.isPending || !selectedAppeal.appealLetter}
                        data-testid="button-mark-submitted"
                      >
                        {submitAppealMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                        <Send className="w-4 h-4 mr-2" />
                        Mark as Submitted
                      </Button>
                    )}

                    {selectedAppeal.status === 'submitted' && (
                      <Button
                        variant="outline"
                        className="w-full"
                        onClick={() => {
                          updateAppealMutation.mutate({
                            id: selectedAppeal.id,
                            updates: { status: 'in_review' },
                          });
                        }}
                      >
                        <Clock className="w-4 h-4 mr-2" />
                        Mark as In Review
                      </Button>
                    )}

                    {(selectedAppeal.status === 'submitted' || selectedAppeal.status === 'in_review') && (
                      <Button
                        variant="default"
                        className="w-full bg-green-600 hover:bg-green-700"
                        onClick={() => setShowResolveDialog(true)}
                      >
                        <Scale className="w-4 h-4 mr-2" />
                        Record Outcome
                      </Button>
                    )}
                  </div>
                )}

                {/* Escalate Option (for lost appeals) */}
                {selectedAppeal.status === 'lost' && selectedAppeal.appealLevel !== 'external_review' && (
                  <Card className="border-orange-200 bg-orange-50">
                    <CardContent className="pt-4">
                      <p className="text-sm text-orange-800 mb-3">
                        This appeal was denied. You can escalate to the next level.
                      </p>
                      <Button
                        variant="outline"
                        className="w-full border-orange-300 text-orange-700 hover:bg-orange-100"
                        onClick={() => escalateAppealMutation.mutate(selectedAppeal.id)}
                        disabled={escalateAppealMutation.isPending}
                      >
                        {escalateAppealMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                        <ArrowRight className="w-4 h-4 mr-2" />
                        Escalate Appeal
                      </Button>
                    </CardContent>
                  </Card>
                )}

                {/* Recovered Amount (for resolved appeals) */}
                {selectedAppeal.status === 'won' || selectedAppeal.status === 'partial' ? (
                  <Card className="border-green-200 bg-green-50">
                    <CardContent className="pt-4">
                      <div className="flex justify-between items-center">
                        <span className="text-green-800">Recovered Amount</span>
                        <span className="text-2xl font-bold text-green-600">
                          ${parseFloat(selectedAppeal.recoveredAmount || "0").toLocaleString()}
                        </span>
                      </div>
                      {selectedAppeal.insurerResponse && (
                        <div className="mt-3 pt-3 border-t border-green-200">
                          <p className="text-sm text-green-700 font-medium">Insurer Response:</p>
                          <p className="text-sm text-green-800 mt-1">{selectedAppeal.insurerResponse}</p>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ) : null}
              </div>
            )}
          </SheetContent>
        </Sheet>
      </div>
    </div>
  );
}
