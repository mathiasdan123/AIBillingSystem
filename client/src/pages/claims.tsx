import { useState, useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Badge } from "@/components/ui/badge";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage } from "@/lib/apiError";
import { isUnauthorizedError } from "@/lib/authUtils";
import { apiRequest } from "@/lib/queryClient";
import {
  Plus, Search, Send, CheckCircle, Clock, XCircle, AlertCircle,
  DollarSign, FileText, TrendingUp, Ban, Eye, MoreVertical,
  Copy, RefreshCw, Loader2, Scale, Mail, ShieldAlert, ShieldCheck,
  TriangleAlert, CircleAlert, Info, Lightbulb, Download, Printer,
  ChevronsUpDown, Check, Pencil, Trash2
} from "lucide-react";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Link } from "wouter";
import { exportToCsv } from "@/lib/exportUtils";
import { formatDateOnly } from "@/lib/dateOnly";
import { QueryErrorState } from "@/components/QueryErrorState";
import AiDisclaimerBanner from "@/components/AiDisclaimerBanner";
import PrintLayout from "@/components/PrintLayout";
import SuperbillPrintView from "@/components/SuperbillPrintView";
import { Checkbox } from "@/components/ui/checkbox";
import { Progress } from "@/components/ui/progress";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { DemoBadge } from "@/components/DemoBadge";
import InsuranceEditDialog from "@/components/InsuranceEditDialog";
import DenialTriageCard from "@/components/DenialTriageCard";
import ContractualBillOption from "@/components/ContractualBillOption";
import AddPayerDialog from "@/components/AddPayerDialog";
import { Icd10Combobox } from "@/components/Icd10Combobox";

const claimSchema = z.object({
  patientId: z.string().min(1, "Patient is required"),
  sessionId: z.string().optional(),
  insuranceId: z.string().min(1, "Insurance is required"),
  // Derived from the CPT line items, not typed. The server recomputes it
  // from the attached codes on every line-item write.
  totalAmount: z.string().optional(),
  submittedAmount: z.string().optional(),
});

type ClaimFormData = z.infer<typeof claimSchema>;

interface Claim {
  id: number;
  claimNumber: string;
  patientId: number;
  insuranceId: number;
  totalAmount: string;
  submittedAmount: string | null;
  paidAmount: string | null;
  status: string;
  aiReviewScore: string | null;
  aiReviewNotes: string | null;
  denialReason: string | null;
  createdAt: string;
  submittedAt: string | null;
  paidAt: string | null;
  clearinghouseClaimId?: string | null;
  clearinghouseStatus?: string | null;
  clearinghouseStatusValue?: string | null;
  billingOrder?: string | null;
  primaryClaimId?: number | null;
  primaryPaidAmount?: string | null;
  primaryAdjustmentAmount?: string | null;
  cobData?: any;
  authorizationNumber?: string | null;
  holdReason?: string | null;
  denialPrediction?: {
    riskScore: number;
    riskLevel: "low" | "medium" | "high";
    issues: Array<{
      category: string;
      description: string;
      suggestion: string;
      severity: "low" | "medium" | "high" | "critical";
    }>;
    overallRecommendation: string;
    analyzedAt: string;
  } | null;
}

// How each claim_events type renders on the Status timeline.
const CLAIM_EVENT_LOOK: Record<string, { label: string; bg: string; fg: string; Icon: any }> = {
  submitted: { label: 'Submitted', bg: 'bg-indigo-100', fg: 'text-indigo-600', Icon: Send },
  denied: { label: 'Denied', bg: 'bg-red-100', fg: 'text-red-600', Icon: XCircle },
  reopened: { label: 'Reopened to draft', bg: 'bg-amber-100', fg: 'text-amber-700', Icon: RefreshCw },
  voided: { label: 'Voided', bg: 'bg-slate-200', fg: 'text-slate-700', Icon: Ban },
  appeal_created: { label: 'Appeal created', bg: 'bg-blue-100', fg: 'text-blue-600', Icon: Scale },
  appeal_submitted: { label: 'Appeal submitted', bg: 'bg-blue-100', fg: 'text-blue-600', Icon: Mail },
  appeal_resolved: { label: 'Appeal resolved', bg: 'bg-green-100', fg: 'text-green-700', Icon: CheckCircle },
  note_added: { label: 'Internal note', bg: 'bg-slate-100', fg: 'text-slate-600', Icon: FileText },
};

// Comprehensive claim detail component with tabs for billing, payments, and status

/** Pretty-print the stored clearinghouse response; a string that is not JSON is shown as is rather than throwing. */
function formatClearinghouseResponse(value: unknown): string {
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function ClaimFullDetail({ claim: claimProp, lineItems, loadingLineItems, appeals, loadingAppeals, getPatientName, getInsuranceName, getStatusBadge, submitSecondaryMutation, regenerateAppealMutation, onEditInsurance, cptCodes, onLineItemAdded }: {
  claim: any;
  lineItems: any[];
  loadingLineItems: boolean;
  appeals: any[];
  loadingAppeals: boolean;
  getPatientName: (id: number) => string;
  getInsuranceName: (id: number) => string;
  getStatusBadge: (status: string) => string;
  submitSecondaryMutation: any;
  regenerateAppealMutation: any;
  /** Reviewer fix: opens the InsuranceEditDialog for this claim's patient
   *  so insurance can be updated without leaving the claim screen. */
  onEditInsurance?: (patientId: number) => void;
  /** CPT catalog for the add-a-code control below. */
  cptCodes?: any[];
  /** Refetch the claim's line items after one is added. */
  onLineItemAdded?: () => void;
}) {
  // `claimProp` is the list row the user clicked — a snapshot. Editing a line
  // item recalculates the claim total server-side and invalidates every
  // /api/claims* query, so the list row updated while this modal kept
  // showing the stale snapshot ($300 after a 3→2 unit edit that the row
  // already showed as $200; QA sweep 2026-11-18). Read the claim live here;
  // the snapshot only covers the first paint before the fetch lands.
  const { data: liveClaim } = useQuery<any>({
    queryKey: [`/api/claims/${claimProp.id}`],
    enabled: !!claimProp.id,
    retry: false,
  });
  const claim: any = liveClaim ?? claimProp;

  // Append-only history (denials, reopens, submissions, appeal milestones,
  // internal notes). The claims row only has the latest state, so the
  // Status tab used to show nothing after Created/Submitted (QA 2026-11-18).
  const { data: claimEventsData } = useQuery<any[]>({
    queryKey: [`/api/claims/${claimProp.id}/events`],
    enabled: !!claimProp.id,
    retry: false,
  });
  const claimEvents: any[] = Array.isArray(claimEventsData) ? claimEventsData : [];

  // The appeals the biller actually created (appeals table), as opposed to
  // the `appeals` prop, which is the legacy AI recommendation rows. After
  // "Create Appeal" the claim status is 'appeal' and the record lives here,
  // which is why the tab used to say "available for denied claims" with an
  // appeal sitting right there (QA 2026-11-18).
  const { data: filedAppealsData } = useQuery<any[]>({
    queryKey: [`/api/appeals?claimId=${claimProp.id}`],
    enabled: !!claimProp.id,
    retry: false,
  });
  const filedAppeals: any[] = Array.isArray(filedAppealsData) ? filedAppealsData : [];

  const [showAppealLetter, setShowAppealLetter] = useState(false);
  const { toast } = useToast();

  // Add-a-code control. This view was read-only, so a claim that reached it
  // missing a procedure code had no route to fix it — the New Claim dialog
  // had no CPT field either, which is how a claim ended up unbillable with
  // nowhere to correct it. Draft claims only: the submit path rejects edits
  // to anything already sent, and a submitted claim needs a corrected claim
  // rather than a silent amendment.
  const [addingCptCodeId, setAddingCptCodeId] = useState("");
  const [addingUnits, setAddingUnits] = useState(1);
  const [savingLineItem, setSavingLineItem] = useState(false);
  const isDraft = (claim.status || '').toLowerCase() === 'draft';

  // Inline editing of an existing line. Draft claims only — the routes
  // enforce the same rule, this just keeps the controls from appearing on a
  // claim the payer already has.
  const [editingItemId, setEditingItemId] = useState<number | null>(null);
  const [editUnits, setEditUnits] = useState(1);
  const [editRate, setEditRate] = useState("");
  const [editModifier, setEditModifier] = useState("");
  const [editReason, setEditReason] = useState("");
  // Date of service is per line item and drives the service date on the 837P.
  // It was neither shown nor editable here, so a claim created with the wrong
  // date (the server defaults a dateless line to TODAY) could not be corrected
  // from the UI at all — only rebuilt from scratch.
  const [editDate, setEditDate] = useState("");
  // Diagnosis per line. The API has always accepted icd10CodeId on the line
  // PATCH; only the client never sent it, so a diagnosis could be set at
  // creation and never corrected afterwards.
  const [editIcd, setEditIcd] = useState("");
  const [busyItemId, setBusyItemId] = useState<number | null>(null);

  const { data: icd10Options = [] } = useQuery<any[]>({
    queryKey: ['/api/icd10-codes'],
    queryFn: async () => {
      const res = await apiRequest('GET', '/api/icd10-codes');
      return res.json();
    },
  });

  const beginEdit = (item: any) => {
    setEditingItemId(item.id);
    setEditUnits(item.units || 1);
    setEditRate(item.rate ? Number(item.rate).toFixed(2) : "");
    setEditModifier(item.modifier || "");
    setEditReason(item.rateOverrideReason || "");
    setEditDate(item.dateOfService ? String(item.dateOfService).slice(0, 10) : "");
    setEditIcd(item.icd10CodeId ? String(item.icd10CodeId) : "");
  };

  const cancelEdit = () => setEditingItemId(null);

  const saveEdit = async (item: any) => {
    setBusyItemId(item.id);
    try {
      await apiRequest("PATCH", `/api/claims/${claim.id}/line-items/${item.id}`, {
        units: editUnits,
        rate: editRate === "" ? null : editRate,
        modifier: editModifier || null,
        rateOverrideReason: editReason || null,
        dateOfService: editDate || undefined,
        icd10CodeId: editIcd || null,
      });
      toast({ title: "Line item updated" });
      setEditingItemId(null);
      onLineItemAdded?.();
    } catch (error: any) {
      toast({
        title: "Couldn't update line item",
        description: error?.message || "Please try again.",
        variant: "destructive",
      });
    } finally {
      setBusyItemId(null);
    }
  };

  const removeLine = async (item: any) => {
    setBusyItemId(item.id);
    try {
      await apiRequest("DELETE", `/api/claims/${claim.id}/line-items/${item.id}`);
      toast({
        title: "Line item removed",
        description: `${item.cptCode?.code || 'The code'} was removed from this claim.`,
      });
      onLineItemAdded?.();
    } catch (error: any) {
      toast({
        title: "Couldn't remove line item",
        description: error?.message || "Please try again.",
        variant: "destructive",
      });
    } finally {
      setBusyItemId(null);
    }
  };

  const handleAddLineItem = async () => {
    if (!addingCptCodeId) return;
    setSavingLineItem(true);
    try {
      await apiRequest("POST", `/api/claims/${claim.id}/line-items`, {
        cptCodeId: parseInt(addingCptCodeId),
        units: addingUnits,
      });
      const added = cptCodes?.find((c: any) => c.id === parseInt(addingCptCodeId));
      toast({
        title: "Code added",
        description: `${added?.code ?? 'Line item'} added to claim ${claim.claimNumber}.`,
      });
      setAddingCptCodeId("");
      setAddingUnits(1);
      onLineItemAdded?.();
    } catch (error: any) {
      toast({
        title: "Couldn't add code",
        description: error?.message || "Please try again.",
        variant: "destructive",
      });
    } finally {
      setSavingLineItem(false);
    }
  };

  // Reviewer fix #11: surface the patient's outstanding balance on the claim
  // screen so it doesn't take a separate trip into the patient detail
  // Billing tab to find it. Backend already has GET /api/patients/:id/balance.
  const { data: patientBalanceData } = useQuery<{ patientId: number; balance: any }>({
    queryKey: [`/api/patients/${claim.patientId}/balance`],
    enabled: !!claim.patientId,
    retry: false,
  });
  const patientBalance = (() => {
    const b: any = patientBalanceData?.balance;
    if (b == null) return null;
    // balance can be a number, a stringified decimal, or an object with a
    // `balance` / `currentBalance` / `totalBalance` field depending on
    // how storage.getPatientBalance shapes it. Try the common ones.
    const candidates = [b?.balance, b?.currentBalance, b?.totalBalance, b];
    for (const c of candidates) {
      const n = typeof c === 'string' ? parseFloat(c) : typeof c === 'number' ? c : null;
      if (n != null && !isNaN(n)) return n;
    }
    return null;
  })();

  // Fetch payment postings for this claim
  const { data: paymentPostings = [] } = useQuery<any[]>({
    queryKey: [`/api/payment-postings/claim/${claim.id}`],
    enabled: !!claim.id,
  });

  const billed = parseFloat(claim.totalAmount || '0');
  const paid = parseFloat(claim.paidAmount || '0');
  const totalPaymentAmount = paymentPostings.reduce((sum: number, p: any) => sum + parseFloat(p.paymentAmount || '0'), 0);
  const totalAdjustment = paymentPostings.reduce((sum: number, p: any) => sum + parseFloat(p.adjustmentAmount || '0'), 0);
  const totalPatientResp = paymentPostings.reduce((sum: number, p: any) => sum + parseFloat(p.patientResponsibility || '0'), 0);
  const totalDeductible = paymentPostings.reduce((sum: number, p: any) => sum + parseFloat(p.deductibleApplied || '0'), 0);
  const totalCoinsurance = paymentPostings.reduce((sum: number, p: any) => sum + parseFloat(p.coinsuranceAmount || '0'), 0);
  const totalCopay = paymentPostings.reduce((sum: number, p: any) => sum + parseFloat(p.copayAmount || '0'), 0);
  const allowedAmount = paymentPostings.length > 0 ? parseFloat(paymentPostings[0].allowedAmount || '0') : 0;

  const copyAppealLetter = (letter: string) => {
    navigator.clipboard.writeText(letter);
    toast({ title: "Copied", description: "Appeal letter copied to clipboard" });
  };

  return (
    <Tabs defaultValue="billing" className="w-full">
      <TabsList className="grid w-full grid-cols-4">
        <TabsTrigger value="billing">Billing</TabsTrigger>
        <TabsTrigger value="payments" data-testid="tab-payments">Payments</TabsTrigger>
        <TabsTrigger value="status" data-testid="tab-status">Status</TabsTrigger>
        <TabsTrigger value="appeals" data-testid="tab-appeals">Appeals</TabsTrigger>
      </TabsList>

      {/* TAB 1: Billing Summary */}
      <TabsContent value="billing" className="mt-4 space-y-4">
        <div className="grid grid-cols-2 gap-4">
          <div>
            <Label className="text-slate-500 text-xs">Patient</Label>
            <p className="font-medium">{getPatientName(claim.patientId)}</p>
          </div>
          <div>
            <div className="flex items-center justify-between">
              <Label className="text-slate-500 text-xs">Insurance</Label>
              {onEditInsurance && (
                <button
                  type="button"
                  className="text-xs text-blue-600 hover:text-blue-800 hover:underline"
                  onClick={() => onEditInsurance(claim.patientId)}
                  data-testid="button-edit-insurance-from-claim"
                >
                  Edit
                </button>
              )}
            </div>
            <p className="font-medium">{getInsuranceName(claim.insuranceId)}</p>
          </div>
          <div>
            <Label className="text-slate-500 text-xs">Billed Amount</Label>
            <p className="font-medium text-lg">${billed.toFixed(2)}</p>
          </div>
          <div>
            <Label className="text-slate-500 text-xs">Paid Amount</Label>
            <p className={`font-medium text-lg ${paid > 0 ? 'text-green-600' : 'text-slate-400'}`}>
              {paid > 0 ? `$${paid.toFixed(2)}` : '—'}
            </p>
          </div>
          {patientBalance !== null && (
            <div>
              <Label className="text-slate-500 text-xs">Patient Balance</Label>
              <p
                className={`font-medium text-lg ${patientBalance > 0 ? 'text-amber-700' : 'text-slate-400'}`}
                data-testid="text-patient-balance-on-claim"
              >
                {patientBalance > 0 ? `$${patientBalance.toFixed(2)}` : '$0.00'}
              </p>
            </div>
          )}
          {claim.aiReviewScore && (
            <div>
              <Label className="text-slate-500 text-xs">AI Review Score</Label>
              <p className="font-medium">{parseFloat(claim.aiReviewScore).toFixed(0)}%</p>
            </div>
          )}
        </div>

        {/* COB Info */}
        {claim.billingOrder === 'secondary' && claim.primaryPaidAmount && (
          <div className="bg-purple-50 rounded-lg p-3 border border-purple-200">
            <Label className="text-purple-700 font-semibold text-xs">Coordination of Benefits</Label>
            <div className="grid grid-cols-2 gap-2 mt-2 text-sm">
              <div>
                <span className="text-slate-500">Primary Paid:</span>{' '}
                <span className="font-medium text-green-600">${parseFloat(claim.primaryPaidAmount).toFixed(2)}</span>
              </div>
              {claim.primaryAdjustmentAmount && (
                <div>
                  <span className="text-slate-500">Primary Adjustment:</span>{' '}
                  <span className="font-medium">${parseFloat(claim.primaryAdjustmentAmount).toFixed(2)}</span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Line Items Table */}
        <div className="border-t pt-4">
          <Label className="text-slate-700 font-semibold flex items-center gap-2 mb-3">
            <FileText className="w-4 h-4" />
            Line Items
          </Label>
          {loadingLineItems ? (
            <div className="flex items-center justify-center py-4">
              <Loader2 className="w-5 h-5 animate-spin text-slate-400" />
            </div>
          ) : lineItems.length > 0 ? (
            <div className="bg-slate-50 rounded-lg overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="text-left p-2 font-medium text-muted-foreground">CPT</th>
                    <th className="text-left p-2 font-medium text-muted-foreground">Description</th>
                    <th className="text-left p-2 font-medium text-muted-foreground">Date of Service</th>
                    <th className="text-center p-2 font-medium text-muted-foreground">Mod</th>
                    <th className="text-center p-2 font-medium text-muted-foreground">Units</th>
                    <th className="text-right p-2 font-medium text-muted-foreground">Rate</th>
                    <th className="text-right p-2 font-medium text-muted-foreground">Amount</th>
                    {isDraft && <th className="w-24" />}
                  </tr>
                </thead>
                <tbody>
                  {lineItems.map((item: any, index: number) => {
                    const editing = editingItemId === item.id;
                    const busy = busyItemId === item.id;
                    // The line was billed off the fee schedule on purpose.
                    const offSchedule =
                      item.standardRate &&
                      parseFloat(item.standardRate).toFixed(2) !== parseFloat(item.rate || '0').toFixed(2);
                    return (
                      <tr key={item.id ?? index} className="border-t border-slate-200">
                        <td className="p-2">
                          <span className="font-mono bg-blue-100 text-blue-800 px-2 py-0.5 rounded text-xs">
                            {item.cptCode?.code || item.cptCodeId}
                          </span>
                        </td>
                        <td className="p-2 text-muted-foreground text-xs">
                          {item.cptCode?.description || 'N/A'}
                          {/* Diagnosis. A line with none is denied by the payer,
                              so its absence must be visible rather than blank. */}
                          {editing ? (
                            <Icd10Combobox
                              codes={icd10Options}
                              value={editIcd}
                              onChange={setEditIcd}
                              className="mt-1 h-7 text-xs"
                              testId="edit-line-icd"
                            />
                          ) : (
                            <div className="mt-0.5">
                              {item.icd10Code?.code ? (
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  Dx {item.icd10Code.code}
                                </span>
                              ) : (
                                <span
                                  className="text-[11px] text-amber-700"
                                  title="A claim line with no diagnosis is denied by the payer."
                                  data-testid={`missing-dx-${item.id}`}
                                >
                                  No diagnosis — payer will deny this line
                                </span>
                              )}
                            </div>
                          )}
                          {offSchedule && !editing && (
                            <span
                              className="ml-2 text-amber-700"
                              title={
                                item.rateOverrideReason
                                  ? `Reason: ${item.rateOverrideReason}`
                                  : 'No reason recorded'
                              }
                              data-testid={`badge-off-schedule-${item.id}`}
                            >
                              (custom charge — standard ${parseFloat(item.standardRate).toFixed(2)})
                            </span>
                          )}
                          {editing && (
                            <Input
                              value={editReason}
                              onChange={(e) => setEditReason(e.target.value)}
                              placeholder="Reason for custom charge (optional)"
                              className="mt-1 h-7 text-xs"
                            />
                          )}
                        </td>
                        <td className="p-2 text-xs whitespace-nowrap">
                          {editing ? (
                            <Input
                              type="date"
                              value={editDate}
                              max={new Date().toISOString().split('T')[0]}
                              onChange={(e) => setEditDate(e.target.value)}
                              className="h-7 text-xs w-36"
                              aria-label="Date of service"
                              data-testid={`input-line-date-${item.id}`}
                            />
                          ) : item.dateOfService ? (
                            String(item.dateOfService).slice(0, 10)
                          ) : (
                            // Never render a blank here. A missing date does not
                            // mean "none" — the server files it as today.
                            <span className="text-amber-700" title="No date recorded — this claim would be filed dated today.">
                              not set
                            </span>
                          )}
                        </td>
                        <td className="p-2 text-center text-xs">
                          {editing ? (
                            <Input
                              value={editModifier}
                              onChange={(e) => setEditModifier(e.target.value)}
                              placeholder="—"
                              className="w-14 h-7 text-center text-xs mx-auto"
                              aria-label="Modifier"
                            />
                          ) : (
                            item.modifier || '—'
                          )}
                        </td>
                        <td className="p-2 text-center">
                          {editing ? (
                            <Input
                              type="number"
                              min="1"
                              value={editUnits}
                              onChange={(e) => setEditUnits(parseInt(e.target.value) || 1)}
                              className="w-16 h-7 text-center mx-auto"
                              aria-label="Units"
                            />
                          ) : (
                            item.units || 1
                          )}
                        </td>
                        <td className="p-2 text-right text-xs">
                          {editing ? (
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              value={editRate}
                              onChange={(e) => setEditRate(e.target.value)}
                              placeholder="standard"
                              className="w-24 h-7 text-right ml-auto"
                              aria-label="Rate"
                            />
                          ) : item.rate ? (
                            `$${parseFloat(item.rate).toFixed(2)}`
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="p-2 text-right font-medium">
                          ${(editing
                            ? (parseFloat(editRate || item.standardRate || item.rate || '0') || 0) * editUnits
                            : parseFloat(item.amount || item.chargeAmount || '0')
                          ).toFixed(2)}
                        </td>
                        {isDraft && (
                          <td className="p-2">
                            <div className="flex items-center justify-end gap-1">
                              {busy ? (
                                <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                              ) : editing ? (
                                <>
                                  <Button
                                    type="button" variant="ghost" size="sm"
                                    onClick={() => saveEdit(item)}
                                    aria-label="Save line item"
                                    data-testid={`button-save-line-${item.id}`}
                                  >
                                    <Check className="w-4 h-4 text-green-600" />
                                  </Button>
                                  <Button
                                    type="button" variant="ghost" size="sm"
                                    onClick={cancelEdit}
                                    aria-label="Cancel edit"
                                  >
                                    <XCircle className="w-4 h-4 text-slate-400" />
                                  </Button>
                                </>
                              ) : (
                                <>
                                  <Button
                                    type="button" variant="ghost" size="sm"
                                    onClick={() => beginEdit(item)}
                                    aria-label="Edit line item"
                                    data-testid={`button-edit-line-${item.id}`}
                                  >
                                    <Pencil className="w-4 h-4 text-slate-500" />
                                  </Button>
                                  <Button
                                    type="button" variant="ghost" size="sm"
                                    onClick={() => removeLine(item)}
                                    aria-label="Remove line item"
                                    data-testid={`button-delete-line-${item.id}`}
                                  >
                                    <Trash2 className="w-4 h-4 text-red-500" />
                                  </Button>
                                </>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot className="border-t-2 border-slate-300 bg-slate-100">
                  <tr>
                    <td colSpan={6} className="p-2 text-right font-semibold">Total Billed:</td>
                    <td className="p-2 text-right font-bold">${billed.toFixed(2)}</td>
                    {isDraft && <td />}
                  </tr>
                </tfoot>
              </table>
            </div>
          ) : (
            <p className="text-sm text-slate-500 text-center py-4 bg-slate-50 rounded-lg">
              No line items — this claim has nothing to bill yet.
            </p>
          )}

          {isDraft && (
            <div className="mt-3 flex items-center gap-2">
              <div className="flex-1 min-w-0">
                <Select value={addingCptCodeId} onValueChange={setAddingCptCodeId}>
                  <SelectTrigger data-testid="select-add-line-item-cpt">
                    <SelectValue placeholder="Add a CPT code..." />
                  </SelectTrigger>
                  <SelectContent>
                    {cptCodes?.map((cpt: any) => (
                      <SelectItem key={cpt.id} value={cpt.id.toString()}>
                        {cpt.code} - {cpt.description}{cpt.baseRate ? ` ($${cpt.baseRate})` : " — no charge set"}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="w-16 shrink-0">
                <Input
                  type="number"
                  min="1"
                  value={addingUnits}
                  onChange={(e) => setAddingUnits(parseInt(e.target.value) || 1)}
                  aria-label="Units"
                />
              </div>
              <Button
                type="button"
                size="sm"
                className="shrink-0"
                onClick={handleAddLineItem}
                disabled={!addingCptCodeId || savingLineItem}
                data-testid="button-add-line-item"
              >
                {savingLineItem ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <>
                    <Plus className="w-4 h-4 mr-1" />
                    Add
                  </>
                )}
              </Button>
            </div>
          )}

          {/* ICD-10 Diagnosis Codes */}
          {lineItems.some((item: any) => item.icd10Code) && (
            <div className="mt-3">
              <Label className="text-slate-500 text-xs">Diagnosis Codes (ICD-10)</Label>
              <div className="flex flex-wrap gap-2 mt-1">
                {lineItems.filter((item: any) => item.icd10Code).map((item: any, i: number) => (
                  <Badge key={i} variant="outline" className="text-xs">
                    <span className="font-mono">{item.icd10Code?.code}</span>
                    <span className="ml-1 text-slate-500">- {item.icd10Code?.description}</span>
                  </Badge>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Secondary Insurance Submit */}
        {claim.status === 'paid' && claim.billingOrder !== 'secondary' && (
          <div className="border-t pt-4">
            <div className="flex items-center justify-between">
              <div>
                <Label className="text-slate-700 font-semibold">Secondary Insurance</Label>
                <p className="text-sm text-slate-500">Submit remaining balance to secondary</p>
              </div>
              <Button
                onClick={() => submitSecondaryMutation.mutate(claim.id)}
                disabled={submitSecondaryMutation.isPending}
                className="bg-purple-600 hover:bg-purple-700"
                size="sm"
              >
                {submitSecondaryMutation.isPending ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Copy className="w-4 h-4 mr-1" />}
                Submit to Secondary
              </Button>
            </div>
          </div>
        )}
      </TabsContent>

      {/* TAB 2: Payment & Adjustments */}
      <TabsContent value="payments" className="mt-4 space-y-4">
        {/* Payment Summary Bar */}
        <div className="bg-slate-50 rounded-lg p-4 border">
          <Label className="text-slate-700 font-semibold mb-3 block">Payment Breakdown</Label>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-4">
            <div className="text-center">
              <p className="text-xs text-slate-500 uppercase">Billed</p>
              <p className="text-lg font-bold">${billed.toFixed(2)}</p>
            </div>
            <div className="text-center">
              <p className="text-xs text-slate-500 uppercase">Allowed</p>
              <p className="text-lg font-bold text-blue-600">{allowedAmount > 0 ? `$${allowedAmount.toFixed(2)}` : '—'}</p>
            </div>
            <div className="text-center">
              <p className="text-xs text-slate-500 uppercase">Paid</p>
              <p className="text-lg font-bold text-green-600">${(totalPaymentAmount || paid).toFixed(2)}</p>
            </div>
            <div className="text-center">
              <p className="text-xs text-slate-500 uppercase">Patient Resp.</p>
              <p className="text-lg font-bold text-amber-600">{totalPatientResp > 0 ? `$${totalPatientResp.toFixed(2)}` : '—'}</p>
            </div>
          </div>

          {/* Visual breakdown bar */}
          {billed > 0 && (totalPaymentAmount > 0 || paid > 0) && (
            <div className="w-full h-6 rounded-full overflow-hidden flex bg-slate-200">
              {(totalPaymentAmount || paid) > 0 && (
                <div
                  className="bg-green-500 h-full flex items-center justify-center text-[10px] text-white font-medium"
                  style={{ width: `${Math.min(((totalPaymentAmount || paid) / billed) * 100, 100)}%` }}
                >
                  Paid
                </div>
              )}
              {totalAdjustment > 0 && (
                <div
                  className="bg-orange-400 h-full flex items-center justify-center text-[10px] text-white font-medium"
                  style={{ width: `${Math.min((totalAdjustment / billed) * 100, 50)}%` }}
                >
                  Adj
                </div>
              )}
              {totalPatientResp > 0 && (
                <div
                  className="bg-amber-400 h-full flex items-center justify-center text-[10px] text-white font-medium"
                  style={{ width: `${Math.min((totalPatientResp / billed) * 100, 50)}%` }}
                >
                  Patient
                </div>
              )}
            </div>
          )}
        </div>

        {/* Patient Responsibility Breakdown */}
        {(totalDeductible > 0 || totalCoinsurance > 0 || totalCopay > 0) && (
          <div className="bg-amber-50 rounded-lg p-4 border border-amber-200">
            <Label className="text-amber-800 font-semibold text-sm mb-2 block">Patient Responsibility Breakdown</Label>
            <div className="grid grid-cols-3 gap-4 text-sm">
              <div>
                <span className="text-slate-500">Deductible:</span>
                <p className="font-medium">${totalDeductible.toFixed(2)}</p>
              </div>
              <div>
                <span className="text-slate-500">Coinsurance:</span>
                <p className="font-medium">${totalCoinsurance.toFixed(2)}</p>
              </div>
              <div>
                <span className="text-slate-500">Copay:</span>
                <p className="font-medium">${totalCopay.toFixed(2)}</p>
              </div>
            </div>
          </div>
        )}

        {/* Payment Postings Timeline */}
        <div className="border-t pt-4">
          <Label className="text-slate-700 font-semibold flex items-center gap-2 mb-3">
            <DollarSign className="w-4 h-4" />
            Payment History
          </Label>
          {paymentPostings.length > 0 ? (
            <div className="space-y-3">
              {paymentPostings.map((posting: any, index: number) => (
                <div key={posting.id || index} className={`rounded-lg p-3 border ${posting.reversed ? 'bg-red-50 border-red-200' : 'bg-card border-slate-200'}`}>
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                      {posting.reversed ? (
                        <Badge className="bg-red-100 text-red-700 text-xs">Reversed</Badge>
                      ) : (
                        <Badge className="bg-green-100 text-green-700 text-xs">Posted</Badge>
                      )}
                      <span className="text-sm font-medium">${parseFloat(posting.paymentAmount || '0').toFixed(2)}</span>
                    </div>
                    <span className="text-xs text-slate-500">
                      {/* payment_date is a calendar day; new Date('YYYY-MM-DD') is UTC midnight and
                          rendered a day early west of UTC (billing pass 2026-11-19: 11/12 vs Nov 13 everywhere else). */}
                      {posting.paymentDate ? formatDateOnly(posting.paymentDate) : '—'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-xs text-muted-foreground">
                    {posting.payerName && <div><span className="text-slate-400">Payer:</span> {posting.payerName}</div>}
                    {posting.checkNumber && <div><span className="text-slate-400">Check/EFT:</span> {posting.checkNumber}</div>}
                    {posting.allowedAmount && <div><span className="text-slate-400">Allowed:</span> ${parseFloat(posting.allowedAmount).toFixed(2)}</div>}
                    {posting.adjustmentAmount && parseFloat(posting.adjustmentAmount) > 0 && (
                      <div><span className="text-slate-400">Adjustment:</span> ${parseFloat(posting.adjustmentAmount).toFixed(2)}</div>
                    )}
                    {posting.adjustmentReason && <div className="col-span-2"><span className="text-slate-400">Reason:</span> {posting.adjustmentReason}</div>}
                    {posting.remarkCode && <div className="col-span-2"><span className="text-slate-400">Remark:</span> {posting.remarkCode}</div>}
                    {posting.reversed && posting.reversalReason && (
                      <div className="col-span-2 text-red-600"><span className="text-red-400">Reversal Reason:</span> {posting.reversalReason}</div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-slate-500 text-center py-6 bg-slate-50 rounded-lg">
              {claim.status === 'paid' ? 'No detailed payment postings recorded' : 'No payments posted yet'}
            </p>
          )}
        </div>

        {/* Adjustment Summary. A denied claim's adjustment is the denied
            charge, recoverable by appeal or correction — not a contractual
            write-off, so the write-off % is not shown for it. */}
        {totalAdjustment > 0 && (
          <div className="border-t pt-4">
            <Label className="text-slate-700 font-semibold text-sm mb-2 block">Adjustment Summary</Label>
            <div className="bg-orange-50 rounded-lg p-3 border border-orange-200 text-sm" data-testid="adjustment-summary">
              <div className="flex justify-between">
                <span>Total Adjustments:</span>
                <span className="font-medium text-orange-700">${totalAdjustment.toFixed(2)}</span>
              </div>
              {(claim.status === 'denied' || claim.status === 'appeal') ? (
                <p className="mt-1 text-xs text-orange-800" data-testid="adjustment-denied-note">
                  Denied by the payer{claim.denialReason ? ` — ${claim.denialReason}` : ''}. This is not a contractual
                  write-off: the amount can be recovered by appeal or by correcting and resubmitting.
                </p>
              ) : billed > 0 && (
                <div className="flex justify-between mt-1">
                  <span>Write-off %:</span>
                  <span className="font-medium">{((totalAdjustment / billed) * 100).toFixed(1)}%</span>
                </div>
              )}
            </div>
          </div>
        )}
      </TabsContent>

      {/* TAB 3: Status & Clearinghouse */}
      <TabsContent value="status" className="mt-4 space-y-4">
        {/* Status Timeline */}
        <div>
          <Label className="text-slate-700 font-semibold mb-3 block">Claim Timeline</Label>
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-full bg-blue-100 flex items-center justify-center"><FileText className="w-4 h-4 text-blue-600" /></div>
              <div>
                <p className="text-sm font-medium">Created</p>
                <p className="text-xs text-slate-500">{new Date(claim.createdAt).toLocaleString()}</p>
              </div>
            </div>
            {claim.submittedAt && !claimEvents.some((ev: any) => ev.eventType === 'submitted') && (
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-indigo-100 flex items-center justify-center"><Send className="w-4 h-4 text-indigo-600" /></div>
                <div>
                  <p className="text-sm font-medium">Submitted</p>
                  <p className="text-xs text-slate-500">{new Date(claim.submittedAt).toLocaleString()}</p>
                </div>
              </div>
            )}
            {/* Recorded history, oldest first. Each row is a claim_events
                entry written at the transition (deny, reopen, submit,
                appeal created/submitted/resolved, internal note). */}
            {claimEvents.map((ev: any) => {
              const look = CLAIM_EVENT_LOOK[ev.eventType] ?? { label: ev.eventType, bg: 'bg-slate-100', fg: 'text-slate-600', Icon: Info };
              const EvIcon = look.Icon;
              return (
                <div key={`ev-${ev.id}`} className="flex items-start gap-3" data-testid={`claim-event-${ev.eventType}`}>
                  <div className={`w-8 h-8 rounded-full ${look.bg} flex items-center justify-center shrink-0`}><EvIcon className={`w-4 h-4 ${look.fg}`} /></div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{look.label}</p>
                    <p className="text-xs text-slate-500">{new Date(ev.createdAt).toLocaleString()}</p>
                    {ev.summary && <p className={`text-xs mt-0.5 ${ev.eventType === 'denied' ? 'text-red-600' : 'text-slate-600'}`}>{ev.summary}</p>}
                    {ev.eventType === 'reopened' && ev.metadata?.previousDenialReason && (
                      <p className="text-xs text-slate-500">Denial reason before reopen: {ev.metadata.previousDenialReason}</p>
                    )}
                    {ev.metadata?.appealId && (
                      <Link href={`/appeals?appealId=${ev.metadata.appealId}`} className="text-xs text-blue-600 hover:underline">Open appeal #{ev.metadata.appealId}</Link>
                    )}
                  </div>
                </div>
              );
            })}
            {claim.paidAt && (
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-green-100 flex items-center justify-center"><CheckCircle className="w-4 h-4 text-green-600" /></div>
                <div>
                  <p className="text-sm font-medium">Paid</p>
                  <p className="text-xs text-slate-500">{new Date(claim.paidAt).toLocaleString()}</p>
                </div>
              </div>
            )}
            {/* Fallback for a denial that predates the events table: the row
                still carries denialReason while the claim is denied. */}
            {claim.status === 'denied' && !claimEvents.some((ev: any) => ev.eventType === 'denied') && (
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-red-100 flex items-center justify-center"><XCircle className="w-4 h-4 text-red-600" /></div>
                <div>
                  <p className="text-sm font-medium">Denied</p>
                  {claim.denialReason && <p className="text-xs text-red-600">{claim.denialReason}</p>}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* What the denial reads as, and the suggested next step. */}
        <DenialTriageCard claimId={claim.id} claimStatus={claim.status} />
        {/* Opt-in, off by default: bill the patient part of a CO-45 adjustment. */}
        <ContractualBillOption claimId={claim.id} claimStatus={claim.status} />

        {/* Clearinghouse Details */}
        {(claim.clearinghouseClaimId || claim.clearinghouseStatus) && (
          <div className="border-t pt-4">
            <Label className="text-slate-700 font-semibold mb-3 block">Clearinghouse</Label>
            <div className="bg-slate-50 rounded-lg p-3 border space-y-2 text-sm">
              {claim.clearinghouseClaimId && (
                <div className="flex justify-between"><span className="text-slate-500">Claim ID:</span><span className="font-mono">{claim.clearinghouseClaimId}</span></div>
              )}
              {claim.clearinghouseStatus && (
                <div className="flex flex-col gap-1">
                  <div className="flex justify-between items-center gap-2">
                    <span className="text-slate-500">Status:</span>
                    <Badge variant="outline" className="font-mono">{claim.clearinghouseStatus}</Badge>
                  </div>
                  {(claim as any).clearinghouseStatusValue && (
                    <div className="text-xs text-slate-600 italic pl-[1px]">
                      {(claim as any).clearinghouseStatusValue}
                    </div>
                  )}
                </div>
              )}
              {claim.clearinghouseSubmittedAt && (
                <div className="flex justify-between"><span className="text-slate-500">Submitted:</span><span>{new Date(claim.clearinghouseSubmittedAt).toLocaleString()}</span></div>
              )}
            </div>
          </div>
        )}

        {/* Clearinghouse Response. Wrapped (whitespace-pre-wrap + break-all)
            and boxed (min-w-0 / max-w-full): a long single-line value used to
            widen the whole tab, forcing horizontal scroll and pushing the
            Clearinghouse "Status:" / "Submitted:" values off the right edge
            (demo retest 2026-11-19). The JSON stays readable; nothing else
            moves. */}
        {claim.clearinghouseResponse && (
          <div className="border-t pt-4 min-w-0 max-w-full">
            <Label className="text-slate-700 font-semibold mb-2 block">Clearinghouse Response</Label>
            <pre
              className="text-xs bg-slate-50 p-3 rounded-lg border max-w-full max-h-48 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-all"
              data-testid="clearinghouse-response"
            >
              {formatClearinghouseResponse(claim.clearinghouseResponse)}
            </pre>
          </div>
        )}

        {/* Denial Prediction */}
        {claim.denialPrediction && (
          <div className="border-t pt-4">
            <Label className="text-slate-700 font-semibold mb-2 block">AI Denial Prediction</Label>
            <div className={`rounded-lg p-3 border ${
              claim.denialPrediction.riskLevel === 'high' ? 'bg-red-50 border-red-200' :
              claim.denialPrediction.riskLevel === 'medium' ? 'bg-yellow-50 border-yellow-200' :
              'bg-green-50 border-green-200'
            }`}>
              <div className="flex items-center justify-between mb-2">
                <span className="font-medium">Risk Level</span>
                <Badge className={
                  claim.denialPrediction.riskLevel === 'high' ? 'bg-red-100 text-red-700' :
                  claim.denialPrediction.riskLevel === 'medium' ? 'bg-yellow-100 text-yellow-700' :
                  'bg-green-100 text-green-700'
                }>
                  {claim.denialPrediction.riskLevel?.toUpperCase()} ({claim.denialPrediction.riskScore}%)
                </Badge>
              </div>
              {claim.denialPrediction.issues?.length > 0 && (
                <ul className="text-xs text-muted-foreground space-y-1 mt-2">
                  {claim.denialPrediction.issues.map((issue: any, i: number) => (
                    <li key={i} className="flex items-start gap-1">
                      <AlertCircle className="w-3 h-3 text-amber-500 mt-0.5 flex-shrink-0" />
                      {typeof issue === 'string' ? issue : issue.description || issue.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {/* AI Review Notes */}
        {claim.aiReviewNotes && (
          <div className="border-t pt-4">
            <Label className="text-slate-500 text-xs">AI Review Notes</Label>
            <p className="text-sm mt-1 p-3 bg-blue-50 rounded-lg">{claim.aiReviewNotes}</p>
          </div>
        )}
      </TabsContent>

      {/* TAB 4: Appeals */}
      <TabsContent value="appeals" className="mt-4 space-y-4">
        {/* Filed appeals (appeals table) come first: shown for denied AND
            appeal-state claims, and for any state that has an appeal row.
            Each links to its draft on the Appeals page. */}
        {filedAppeals.length > 0 && (
          <div className="space-y-2" data-testid="filed-appeals">
            <Label className="text-slate-700 font-semibold flex items-center gap-2">
              <Scale className="w-4 h-4 text-blue-600" />
              Appeals on this claim
            </Label>
            {filedAppeals.map((a: any) => (
              <div key={a.id} className="flex items-center justify-between rounded-lg border bg-card p-3" data-testid={`filed-appeal-${a.id}`}>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">Appeal #{a.id}</span>
                    <Badge variant="outline" className="capitalize">{String(a.appealLevel || 'initial').replace(/_/g, ' ')}</Badge>
                    <Badge className={
                      a.status === 'ready' ? 'bg-blue-100 text-blue-800' :
                      a.status === 'submitted' || a.status === 'in_review' ? 'bg-indigo-100 text-indigo-800' :
                      a.status === 'won' || a.status === 'partial' ? 'bg-green-100 text-green-800' :
                      a.status === 'lost' ? 'bg-red-100 text-red-800' :
                      'bg-yellow-100 text-yellow-800'
                    }>{String(a.status).replace(/_/g, ' ')}</Badge>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {a.deadlineDate ? `Filing deadline ${String(a.deadlineDate).slice(0, 10)}` : 'No filing deadline set'}
                    {a.appealedAmount ? ` · $${a.appealedAmount} appealed` : ''}
                  </p>
                </div>
                <Link href={`/appeals?appealId=${a.id}`} className="text-sm text-blue-600 hover:underline whitespace-nowrap" data-testid={`link-appeal-${a.id}`}>
                  Open appeal
                </Link>
              </div>
            ))}
          </div>
        )}
        {claim.status === 'denied' ? (
          <>
            <div className="flex items-center justify-between">
              <Label className="text-slate-700 font-semibold flex items-center gap-2">
                <Scale className="w-4 h-4 text-blue-600" />
                AI Appeal Recommendations
              </Label>
              <Button
                variant="outline"
                size="sm"
                onClick={() => regenerateAppealMutation.mutate(claim.id)}
                disabled={regenerateAppealMutation.isPending}
              >
                {regenerateAppealMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                <span className="ml-1">Regenerate</span>
              </Button>
            </div>

            {loadingAppeals ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
              </div>
            ) : appeals.length > 0 ? (
              <div className="space-y-4">
                {appeals.map((appeal: any) => (
                  <div key={appeal.id} className="bg-blue-50 rounded-lg p-4 border border-blue-200">
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2">
                        <Badge className={
                          appeal.status === 'pending' ? 'bg-yellow-100 text-yellow-800' :
                          appeal.status === 'sent' ? 'bg-blue-100 text-blue-800' :
                          appeal.status === 'completed' ? 'bg-green-100 text-green-800' :
                          'bg-red-100 text-red-800'
                        }>
                          {appeal.status === 'pending' ? 'Pending' : appeal.status === 'sent' ? 'Sent' : appeal.status === 'completed' ? 'Won' : 'Failed'}
                        </Badge>
                        <Badge variant="outline" className="bg-card">
                          {appeal.parsedNotes?.successProbability || 0}% Success Rate
                        </Badge>
                      </div>
                    </div>
                    {appeal.parsedNotes?.keyArguments && (
                      <div className="mb-3">
                        <p className="text-sm font-medium text-slate-700 mb-1">Key Arguments:</p>
                        <ul className="list-disc list-inside text-sm text-muted-foreground space-y-1">
                          {appeal.parsedNotes.keyArguments.slice(0, 3).map((arg: string, i: number) => (
                            <li key={i}>{arg}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {appeal.parsedNotes?.appealLetter && (
                      <Button variant="outline" size="sm" className="w-full mb-2" onClick={() => setShowAppealLetter(!showAppealLetter)}>
                        <FileText className="w-4 h-4 mr-2" />
                        {showAppealLetter ? 'Hide' : 'View'} Appeal Letter
                      </Button>
                    )}
                    {showAppealLetter && appeal.parsedNotes?.appealLetter && (
                      <div className="bg-card rounded-lg p-3 border mb-3">
                        <div className="flex justify-end mb-1">
                          <Button variant="ghost" size="sm" onClick={() => copyAppealLetter(appeal.parsedNotes.appealLetter)}>
                            <Copy className="w-3 h-3 mr-1" /> Copy
                          </Button>
                        </div>
                        <pre className="text-xs whitespace-pre-wrap font-mono bg-slate-50 p-3 rounded max-h-48 overflow-y-auto">
                          {appeal.parsedNotes.appealLetter}
                        </pre>
                      </div>
                    )}
                    <p className="text-xs text-slate-400">
                      Generated: {new Date(appeal.parsedNotes?.generatedAt || appeal.createdAt).toLocaleString()}
                    </p>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-center py-6 bg-slate-50 rounded-lg">
                <AlertCircle className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                <p className="text-sm text-slate-500">No appeal generated yet</p>
                <Button variant="outline" size="sm" className="mt-2" onClick={() => regenerateAppealMutation.mutate(claim.id)} disabled={regenerateAppealMutation.isPending}>
                  Generate Appeal
                </Button>
              </div>
            )}
          </>
        ) : claim.status === 'appeal' && filedAppeals.length === 0 ? (
          <div className="text-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-blue-600 mx-auto mb-2" />
            <p className="text-slate-500 text-sm">Loading this claim's appeal…</p>
          </div>
        ) : filedAppeals.length === 0 ? (
          <div className="text-center py-8">
            <Scale className="w-12 h-12 text-slate-300 mx-auto mb-4" />
            <p className="text-slate-500">Appeals are available for denied claims</p>
          </div>
        ) : null}
      </TabsContent>
    </Tabs>
  );
}

export default function Claims() {
  const { user, isAuthenticated, isLoading } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [practiceId] = useState(user?.practiceId || 1);
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  // Server-side pagination: the claims list is fetched a page at a time with
  // status/search applied on the server (the full table is no longer shipped).
  const CLAIMS_PAGE_SIZE = 50;
  const [page, setPage] = useState(1);
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchTerm.trim()), 300);
    return () => clearTimeout(t);
  }, [searchTerm]);
  // Any filter change returns to page 1 so the user isn't stranded past the end.
  useEffect(() => { setPage(1); }, [debouncedSearch, statusFilter]);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [showSessionsDialog, setShowSessionsDialog] = useState(false);
  const [showSuperbillDialog, setShowSuperbillDialog] = useState(false);
  const [selectedClaim, setSelectedClaim] = useState<Claim | null>(null);
  const [showDetailDialog, setShowDetailDialog] = useState(false);
  // Export Claims: the button shows a spinner and refuses a second click
  // while the export is being fetched (QA demo pass 2026-11-19, item 7: no
  // visible feedback between the click and the download).
  const [exporting, setExporting] = useState(false);
  // /claims?claimId=N opens that claim's detail once (deep link from the
  // Revenue at Risk queue and the claim timeline; QA demo pass 2026-11-19).
  const deepLinkHandled = useRef(false);
  const handleViewClaimRef = useRef<(claim: Claim) => void>(() => {});
  const [showPayDialog, setShowPayDialog] = useState(false);
  const [showDenyDialog, setShowDenyDialog] = useState(false);
  const [paidAmount, setPaidAmount] = useState("");
  const [denialReason, setDenialReason] = useState("");
  // Reopen & Resubmit dialog state
  const [reopeningClaim, setReopeningClaim] = useState<Claim | null>(null);
  const [reopenReason, setReopenReason] = useState("");
  // Void dialog state
  const [voidingClaim, setVoidingClaim] = useState<Claim | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [selectedInsuranceForSession, setSelectedInsuranceForSession] = useState("");
  const [claimAppeals, setClaimAppeals] = useState<any[]>([]);
  const [loadingAppeals, setLoadingAppeals] = useState(false);
  const [showAppealLetter, setShowAppealLetter] = useState(false);
  const [claimLineItems, setClaimLineItems] = useState<any[]>([]);
  const [loadingLineItems, setLoadingLineItems] = useState(false);

  // Denial prediction state
  const [showDenialPrediction, setShowDenialPrediction] = useState(false);
  const [denialPredictionResult, setDenialPredictionResult] = useState<Claim["denialPrediction"]>(null);
  const [predictingDenial, setPredictingDenial] = useState(false);
  const [preSubmitClaimId, setPreSubmitClaimId] = useState<number | null>(null); // set when Submit triggers denial check
  // Server message from the last failed submission, shown inside the
  // pre-submit risk dialog (which now stays open until the request settles).
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Holds the patient ID whose insurance the user is fixing inline from the
  // scrub-error dialog. Null = the fix-insurance dialog is closed.
  const [insuranceFixPatientId, setInsuranceFixPatientId] = useState<number | null>(null);
  // Payer name we are adding to the directory, from the "not in your list" prompt.
  const [addPayerFor, setAddPayerFor] = useState<string | null>(null);

  // Authorization / scrub state
  const [showAuthDialog, setShowAuthDialog] = useState(false);
  const [authClaimId, setAuthClaimId] = useState<number | null>(null);
  const [authNumber, setAuthNumber] = useState("");
  const [scrubErrors, setScrubErrors] = useState<string[]>([]);
  const [scrubWarnings, setScrubWarnings] = useState<string[]>([]);
  const [showScrubResults, setShowScrubResults] = useState(false);

  // Batch submission state
  const [selectedClaimIds, setSelectedClaimIds] = useState<Set<number>>(new Set());
  const [batchSubmitting, setBatchSubmitting] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    show: boolean;
    total: number;
    succeeded: number;
    failed: number;
    errors: Array<{ claimId: number; error: string }>;
    results: Array<{ claimId: number; claimNumber: string; success: boolean; error?: string }>;
  }>({ show: false, total: 0, succeeded: 0, failed: 0, errors: [], results: [] });

  // Patient search state (shared for claim form + superbill)
  const [claimPatientSearchOpen, setClaimPatientSearchOpen] = useState(false);
  const [claimPatientSearch, setClaimPatientSearch] = useState("");
  const [superbillPatientSearchOpen, setSuperbillPatientSearchOpen] = useState(false);
  const [superbillPatientSearch, setSuperbillPatientSearch] = useState("");

  // Superbill creation state
  const [superbillPatient, setSuperbillPatient] = useState("");
  const [superbillInsurance, setSuperbillInsurance] = useState("");
  const [superbillDate, setSuperbillDate] = useState(new Date().toISOString().split('T')[0]);
  const [superbillLineItems, setSuperbillLineItems] = useState<Array<{
    cptCodeId: string;
    units: number;
    icd10CodeId?: string;
  }>>([{ cptCodeId: "", units: 1 }]);

  // New Claim line items. A claim is its procedure codes — an amount with no
  // CPT codes produces an 837P with zero service lines, which the submit path
  // now rejects outright. Kept separate from the superbill drafts above so the
  // two dialogs don't clobber each other.
  const [newClaimLineItems, setNewClaimLineItems] = useState<Array<{
    cptCodeId: string;
    units: number;
    icd10CodeId?: string;
  }>>([{ cptCodeId: "", units: 1 }]);
  // Date of service. The New Claim dialog had no field for this at all, and
  // the server defaults a line item with no date to TODAY — so a claim for
  // last week's session was filed dated today. The 837P takes its service date
  // from the first line item, so that is a materially wrong claim: the payer
  // denies it, and it misstates when care was actually delivered.
  const [newClaimDateOfService, setNewClaimDateOfService] = useState(
    new Date().toISOString().split('T')[0],
  );

  const addClaimLineItem = () =>
    setNewClaimLineItems((prev) => [...prev, { cptCodeId: "", units: 1 }]);

  const removeClaimLineItem = (index: number) =>
    setNewClaimLineItems((prev) => prev.filter((_, i) => i !== index));

  const updateClaimLineItem = (index: number, field: string, value: any) =>
    setNewClaimLineItems((prev) =>
      prev.map((item, i) => (i === index ? { ...item, [field]: value } : item)),
    );

  const isAdmin = (user as any)?.role === 'admin';
  const isBilling = (user as any)?.role === 'billing';
  const canManageClaims = isAdmin || isBilling;

  const form = useForm<ClaimFormData>({
    resolver: zodResolver(claimSchema),
    defaultValues: {
      patientId: "",
      sessionId: "",
      insuranceId: "",
      totalAmount: "",
      submittedAmount: "",
    },
  });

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
      return;
    }
  }, [isAuthenticated, isLoading, toast]);

  // Sandbox mode blocks transmission server-side (stediService.submitClaim
  // refuses and returns a rejection). It is the DEFAULT for a new practice,
  // and the only place it was visible was Settings — so the first anyone knew
  // of it was a claim they believed they had filed coming back untransmitted.
  // Surface it where claims are actually submitted.
  const { data: practice } = useQuery<{ id: number; sandboxMode?: boolean; isDemo?: boolean }>({
    queryKey: [`/api/practices/${practiceId}`],
    enabled: isAuthenticated && !!practiceId,
    retry: false,
  });
  // The demo practice simulates submissions locally (see the submit route):
  // its banner explains that, instead of the sandbox banner's advice to switch
  // to Live Mode, which a demo prospect cannot and must not follow.
  const isDemoPractice = practice?.isDemo === true;
  // Default-on: treat "not loaded yet" as NOT sandbox so the banner never
  // flashes on a live practice, but treat an explicit true (or a null/absent
  // column, which the DB default makes true) as sandbox.
  const isSandboxMode = practice ? practice.sandboxMode !== false && !isDemoPractice : false;

  // `archived=include`: this list resolves the patient NAME on every claim
  // card, the detail dialog and the insurance-fix dialog, and a claim keeps
  // its patient after the patient is archived. The default list excludes
  // archived patients (that is what archive means for pickers), which made
  // an archived patient's existing claims read "Unknown" (QA 2026-11-18,
  // right after #472). The new-claim picker filters archived rows back out
  // below (`pickablePatients`); the server refuses a new claim for an
  // archived patient regardless.
  const { data: patients } = useQuery<any[]>({
    queryKey: [`/api/patients?practiceId=${practiceId}&archived=include`],
    enabled: isAuthenticated && !!practiceId,
    retry: false,
  });
  const pickablePatients = (patients ?? []).filter((p: any) => !p.archivedAt);

  // Patient names are PHI-encrypted server-side and can't be searched in SQL, so
  // resolve the search term against the decrypted patient list here and pass the
  // matching patient ids along; the server ORs them with a claim-number match.
  const matchedPatientIds = debouncedSearch
    ? (patients || [])
        .filter((p: any) =>
          `${p.firstName ?? ''} ${p.lastName ?? ''}`.toLowerCase().includes(debouncedSearch.toLowerCase()),
        )
        .map((p: any) => p.id)
    : [];

  // Build the paginated/filtered claims URL. The server returns
  // { data: Claim[], pagination: {...} }.
  const claimsListUrl =
    `/api/claims?practiceId=${practiceId}&page=${page}&limit=${CLAIMS_PAGE_SIZE}` +
    (statusFilter && statusFilter !== 'all' ? `&status=${encodeURIComponent(statusFilter)}` : '') +
    (debouncedSearch ? `&search=${encodeURIComponent(debouncedSearch)}` : '') +
    (matchedPatientIds.length > 0 ? `&patientIds=${matchedPatientIds.join(',')}` : '');

  const { data: claimsResp, isLoading: claimsLoading, error: claimsError, refetch: refetchClaims } = useQuery<{
    data: Claim[];
    pagination: { page: number; limit: number; total: number; totalPages: number; hasMore: boolean };
  }>({
    queryKey: [claimsListUrl],
    enabled: isAuthenticated && !!practiceId,
    retry: false,
  });
  const claims = claimsResp?.data;
  const totalClaims = claimsResp?.pagination?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalClaims / CLAIMS_PAGE_SIZE));
  // If the result set shrinks (e.g. a mutation) while we're past the last page,
  // snap back so the user isn't stranded on an empty page.
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  // Status counts + sums for the stat tiles, across ALL claims (not just this page).
  const { data: claimsSummary } = useQuery<{
    total: number; draft: number; submitted: number; paid: number; denied: number; held: number; voided?: number;
    // The shared rate cohort (sent at least once, demo rows excluded).
    transmitted?: number; transmittedPaid?: number; transmittedDenied?: number;
    totalAmount: number; paidAmount: number; pendingAmount: number;
  }>({
    queryKey: [`/api/claims/summary?practiceId=${practiceId}`],
    enabled: isAuthenticated && !!practiceId,
    retry: false,
  });

  // Claim keys now carry page/status/search, so a fixed-key invalidation won't
  // match. Invalidate every claims query (list pages + summary) by prefix.
  const invalidateClaims = () =>
    queryClient.invalidateQueries({
      predicate: (q) =>
        typeof q.queryKey[0] === 'string' &&
        ((q.queryKey[0] as string).startsWith('/api/claims') ||
          (q.queryKey[0] as string).startsWith('/api/analytics/claims-rollup')),
    });

  const { data: insurances } = useQuery<any[]>({
    queryKey: ['/api/insurances'],
    enabled: isAuthenticated,
    retry: false,
  });

  useEffect(() => {
    if (!isAuthenticated || deepLinkHandled.current) return;
    const raw = new URLSearchParams(window.location.search).get("claimId");
    const claimId = raw ? parseInt(raw, 10) : NaN;
    if (!Number.isInteger(claimId) || claimId <= 0) return;
    deepLinkHandled.current = true;
    (async () => {
      try {
        // Fetched by id rather than looked up in the current page: the linked
        // claim may be on another page or filtered out of the list.
        const res = await apiRequest("GET", `/api/claims/${claimId}`);
        handleViewClaimRef.current(await res.json());
      } catch {
        toast({ title: "Claim not found", description: `Claim ${claimId} could not be opened.`, variant: "destructive" });
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated]);

  const { data: cptCodes } = useQuery<any[]>({
    queryKey: ['/api/cpt-codes'],
    enabled: isAuthenticated,
    retry: false,
  });

  const { data: icd10Codes } = useQuery<any[]>({
    queryKey: ['/api/icd10-codes'],
    enabled: isAuthenticated,
    retry: false,
  });

  const { data: unbilledSessions, isLoading: sessionsLoading } = useQuery<any[]>({
    queryKey: [`/api/sessions/unbilled?practiceId=${practiceId}`],
    enabled: isAuthenticated && showSessionsDialog,
    retry: false,
  });

  const generateSuperbillMutation = useMutation({
    mutationFn: async ({ sessionId, insuranceId }: { sessionId: number; insuranceId?: number }) => {
      const response = await apiRequest("POST", `/api/sessions/${sessionId}/generate-claim`, {
        insuranceId: insuranceId || null,
      });
      return response.json();
    },
    onSuccess: (data) => {
      invalidateClaims();
      queryClient.invalidateQueries({ queryKey: [`/api/sessions/unbilled?practiceId=${practiceId}`] });
      toast({
        title: "Claim Created",
        description: `Claim ${data.claim.claimNumber} created for $${data.superbillDetails.totalAmount}`,
      });
      setShowSessionsDialog(false);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to generate superbill",
        variant: "destructive",
      });
    },
  });

  const createSuperbillMutation = useMutation({
    mutationFn: async (data: {
      patientId: number;
      insuranceId?: number;
      dateOfService: string;
      lineItems: Array<{ cptCodeId: number; units: number; icd10CodeId?: number }>;
    }) => {
      const response = await apiRequest("POST", "/api/superbills", data);
      return response.json();
    },
    onSuccess: (data) => {
      invalidateClaims();
      toast({
        title: "Superbill Created",
        // This endpoint returns a SUPERBILL, not a claim. The old message read
        // `data.claim.claimNumber`, which this response has never contained —
        // it would have thrown on the one path that was supposed to mean
        // success.
        description: `Superbill created for $${data.totalAmount}. Find it under Superbills to finalize and send.`,
      });
      setShowSuperbillDialog(false);
      // Reset form
      setSuperbillPatient("");
      setSuperbillInsurance("");
      setSuperbillDate(new Date().toISOString().split('T')[0]);
      setSuperbillLineItems([{ cptCodeId: "", units: 1 }]);
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't create superbill",
        // The server explains actionable failures precisely — an unpriced CPT
        // code, or a missing diagnosis. Replacing that with a generic string
        // would leave the user with no idea what to fix.
        description: error?.message || "Failed to create superbill",
        variant: "destructive",
      });
    },
  });

  const handleCreateSuperbill = () => {
    if (!superbillPatient) {
      toast({ title: "Error", description: "Please select a patient", variant: "destructive" });
      return;
    }
    const validLineItems = superbillLineItems.filter(item => item.cptCodeId);
    if (validLineItems.length === 0) {
      toast({ title: "Error", description: "Please add at least one CPT code", variant: "destructive" });
      return;
    }

    createSuperbillMutation.mutate({
      patientId: parseInt(superbillPatient),
      insuranceId: superbillInsurance ? parseInt(superbillInsurance) : undefined,
      dateOfService: superbillDate,
      lineItems: validLineItems.map(item => ({
        cptCodeId: parseInt(item.cptCodeId),
        units: item.units,
        icd10CodeId: item.icd10CodeId ? parseInt(item.icd10CodeId) : undefined,
      })),
    });
  };

  const addLineItem = () => {
    setSuperbillLineItems([...superbillLineItems, { cptCodeId: "", units: 1 }]);
  };

  const removeLineItem = (index: number) => {
    if (superbillLineItems.length > 1) {
      setSuperbillLineItems(superbillLineItems.filter((_, i) => i !== index));
    }
  };

  const updateLineItem = (index: number, field: string, value: any) => {
    const updated = [...superbillLineItems];
    updated[index] = { ...updated[index], [field]: value };
    setSuperbillLineItems(updated);
  };

  const calculateSuperbillTotal = () => {
    return superbillLineItems.reduce((total, item) => {
      if (!item.cptCodeId || !cptCodes) return total;
      const cptCode = cptCodes.find((c: any) => c.id === parseInt(item.cptCodeId));
      if (!cptCode) return total;
      return total + (parseFloat(cptCode.baseRate || '289') * item.units);
    }, 0);
  };

  const lineItemAmount = (cptCodeId: string, units: number) => {
    if (!cptCodeId || !cptCodes) return 0;
    const cpt = cptCodes.find((c: any) => c.id === parseInt(cptCodeId));
    if (!cpt) return 0;
    return parseFloat(cpt.baseRate || '0') * units;
  };

  const calculateClaimTotal = () =>
    newClaimLineItems.reduce(
      (total, item) => total + lineItemAmount(item.cptCodeId, item.units),
      0,
    );

  // Codes the user has picked that this practice has no charge for. The
  // server refuses these, so surface it while the dialog is still open
  // rather than after they hit Create.
  const unpricedClaimCodes = newClaimLineItems
    .filter((item) => item.cptCodeId)
    .map((item) => cptCodes?.find((c: any) => c.id === parseInt(item.cptCodeId)))
    .filter((cpt: any) => cpt && !cpt.baseRate)
    .map((cpt: any) => cpt.code);

  // Prefill each line's diagnosis from the patient's most recent claim.
  // A weekly-therapy patient's diagnosis rarely changes; re-picking it per
  // line was the most repetitive click in the flow. A default only — every
  // line stays editable, and lines the biller already set are left alone.
  const watchedPatientId = form.watch("patientId");
  useEffect(() => {
    if (!watchedPatientId) return;
    let cancelled = false;
    apiRequest("GET", `/api/patients/${watchedPatientId}/last-diagnosis`)
      .then((r) => r.json())
      .then((last: any) => {
        if (cancelled || !last?.icd10CodeId) return;
        setNewClaimLineItems((items) =>
          items.map((item) =>
            item.icd10CodeId ? item : { ...item, icd10CodeId: String(last.icd10CodeId) },
          ),
        );
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [watchedPatientId]);

  const createClaimMutation = useMutation({
    mutationFn: async (data: ClaimFormData) => {
      const validLineItems = newClaimLineItems.filter((item) => item.cptCodeId);
      const response = await apiRequest("POST", "/api/claims", {
        ...data,
        practiceId,
        totalAmount: calculateClaimTotal(),
        submittedAmount: data.submittedAmount ? parseFloat(data.submittedAmount) : null,
        patientId: parseInt(data.patientId),
        sessionId: data.sessionId ? parseInt(data.sessionId) : null,
        insuranceId: parseInt(data.insuranceId),
      });
      const created = await response.json();
      // POST /api/claims answers { message, claim } — NOT the claim itself.
      // Reading `.id` off the envelope yielded undefined, so every line item
      // was posted to /api/claims/undefined/line-items and rejected. The claim
      // was created; only its codes were lost, which is why a "failed" claim
      // still turned up in the list with no procedures on it.
      // Accept either shape so this cannot break again if the envelope changes.
      const claimId = created?.claim?.id ?? created?.id;
      if (!claimId) {
        throw new Error(
          'The claim was created but the server did not return its id, so the CPT codes were not attached. Open the claim and add them there.',
        );
      }
      const claim = created?.claim ?? created;

      // Line items are a second call — the claim POST has no nested-line-item
      // contract. The server recomputes the claim total after each add, so the
      // stored total always matches the codes actually attached.
      for (const item of validLineItems) {
        await apiRequest("POST", `/api/claims/${claimId}/line-items`, {
          cptCodeId: parseInt(item.cptCodeId),
          icd10CodeId: item.icd10CodeId ? parseInt(item.icd10CodeId) : undefined,
          units: item.units,
          dateOfService: newClaimDateOfService,
        });
      }
      return claim;
    },
    onSuccess: () => {
      invalidateClaims();
      toast({
        title: "Success",
        description: "Claim created successfully with AI review",
      });
      setShowCreateDialog(false);
      form.reset();
      setNewClaimLineItems([{ cptCodeId: "", units: 1 }]);
    },
    onError: (error) => {
      if (isUnauthorizedError(error)) {
        toast({
          title: "Unauthorized",
          description: "You are logged out. Logging in again...",
          variant: "destructive",
        });
        setTimeout(() => {
          window.location.href = "/api/login";
        }, 500);
        return;
      }
      toast({
        title: "Error",
        // The server explains actionable failures precisely — an unpriced CPT
        // code, a missing charge, a rejected date. A hardcoded string threw all
        // of that away and left the user with nothing to act on.
        description: error?.message?.replace(/^\d{3}:\s*/, '') || "Failed to create claim",
        variant: "destructive",
      });
    },
  });

  // Rehearse the claim: builds and sends the SAME 837P with usageIndicator
  // 'T', which Stedi's test clearinghouse acknowledges and never forwards to
  // the payer. Leaves no trace on the claim — no status change, no submitted
  // date. Exists because the first claim a practice ever files was otherwise
  // also the first real test of the submission path.
  const dryRunMutation = useMutation({
    // The app-wide default (queryClient.ts) auto-retries a failed mutation up
    // to 2 more times with backoff. Combined with the 25s client timeout
    // below, a single slow/hung attempt silently became three -- turning a
    // ~70s hang into ~4 minutes, worse than having no timeout at all. A
    // user-visible retry (clicking the button again) is the right recovery
    // here, not an invisible automatic one stacked on top of an already-slow
    // external call.
    retry: false,
    mutationFn: async (claimId: number) => {
      // The server's own Stedi call is capped at 20s, but nothing here
      // bounded the client's wait on top of that -- if anything upstream
      // (a proxy, a stalled connection) delayed the response past what the
      // server-side timeout alone accounts for, this button would spin
      // indefinitely with no way out but a page reload. 25s gives the
      // server's timeout a moment to actually return before giving up here.
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25000);
      let res: Response;
      try {
        res = await fetch(`/api/claims/${claimId}/submit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dryRun: true }),
          credentials: "include",
          signal: controller.signal,
        });
      } catch (err: any) {
        if (err?.name === "AbortError") {
          throw new Error("Test run is taking too long. Please try again in a moment.");
        }
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
      const data = await res.json();
      if (!res.ok && !data?.dryRun) {
        throw new Error(data.message || "Test run failed");
      }
      return data;
    },
    onSuccess: (data: any) => {
      if (data.inconclusive) {
        toast({
          title: "Test run couldn't reach the clearinghouse",
          description: data.message,
          variant: "destructive",
        });
        return;
      }
      if (data.success) {
        toast({
          title: "Test run passed — nothing was sent to the payer",
          description:
            "The clearinghouse accepted this claim. Submitting for real should work.",
        });
        return;
      }
      toast({
        title: "Test run rejected — fix these before filing",
        description:
          (data.errors ?? []).join(' • ') || 'The clearinghouse did not accept this claim.',
        variant: "destructive",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Test run failed",
        description: String(error?.message ?? '').replace(/^\d{3}:\s*/, '') || "Please try again.",
        variant: "destructive",
      });
    },
  });

  // Draft claim pending deletion, confirmed through an in-page AlertDialog.
  // QA 2026-11-18: the row menu called window.confirm() from the menu item's
  // click handler. A native confirm() blocks the event loop while Radix's
  // DropdownMenu is mid-close (pointer-events locked on <body>, focus being
  // returned to the trigger), and the tab froze with no dialog visible,
  // reproduced twice. The menu item now only records which claim to delete;
  // the dialog renders outside the menu and runs the mutation on confirm.
  const [claimPendingDelete, setClaimPendingDelete] = useState<Claim | null>(null);
  // Server message from the last failed delete, shown inside the confirm
  // dialog (demo pass 2026-11-19: a 500 produced no visible error at all).
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const deleteClaimMutation = useMutation({
    // The app-wide default retries a 5xx three times with backoff. For a
    // DELETE that is both wrong (a destructive call repeating itself) and the
    // reason the failure looked silent: the error toast only arrived ~7s
    // later, after the user had moved on.
    retry: false,
    mutationFn: async (claimId: number) => {
      const res = await apiRequest("DELETE", `/api/claims/${claimId}`);
      return res.json();
    },
    onSuccess: () => {
      setClaimPendingDelete(null);
      setDeleteError(null);
      invalidateClaims();
      toast({ title: "Draft claim deleted" });
    },
    onError: (error: any) => {
      const message = apiErrorMessage(error, "Please try again.");
      setDeleteError(message);
      toast({
        title: "Couldn't delete this claim",
        description: message,
        variant: "destructive",
      });
    },
  });

  const submitClaimMutation = useMutation({
    // See dryRunMutation above: the app-wide default auto-retry stacked on
    // top of a slow external call turns one hang into three. Especially
    // wrong for a real submission -- an invisible auto-retry is exactly the
    // duplicate-submission risk the timeout's own error message warns
    // against, before the user ever sees that warning.
    retry: false,
    mutationFn: async (claimId: number) => {
      // Same client-side bound as dryRunMutation above -- the server's own
      // Stedi call is capped at 20s, but nothing stopped this button from
      // spinning indefinitely if the response took longer than that to
      // actually arrive.
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25000);
      let res: Response;
      try {
        res = await fetch(`/api/claims/${claimId}/submit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
          credentials: "include",
          signal: controller.signal,
        });
      } catch (err: any) {
        if (err?.name === "AbortError") {
          throw new Error("Submission is taking too long. Please check the claim's status before retrying.");
        }
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
      const data = await res.json();
      if (!res.ok) {
        // Attach the parsed body to the error so onError can read scrub results
        const err: any = new Error(data.message || "Failed to submit claim");
        err.status = res.status;
        err.scrubResult = data.scrubResult;
        throw err;
      }
      return data;
    },
    onSuccess: (data) => {
      invalidateClaims();
      // The pre-submit risk dialog stays open while the request is in flight
      // (so a failure can be shown in it); the result is in, so close it.
      setShowDenialPrediction(false);
      setPreSubmitClaimId(null);
      setSubmitError(null);
      // Show scrub warnings if present
      if (data.scrubResult?.warnings?.length > 0) {
        setScrubWarnings(data.scrubResult.warnings);
        setScrubErrors([]);
        setShowScrubResults(true);
      }
      toast({
        title: data.simulated ? "Submission simulated (demo)" : data.success ? "Success" : "Error",
        description: data.simulated
          ? "Marked submitted here. Nothing was sent to a clearinghouse or payer."
          : data.submissionMethod === 'stedi'
            ? "Claim submitted to clearinghouse"
            : data.message,
        variant: data.success ? "default" : "destructive",
      });
    },
    onError: (error: any) => {
      if (isUnauthorizedError(error)) {
        toast({
          title: "Unauthorized",
          description: "You are logged out. Logging in again...",
          variant: "destructive",
        });
        setTimeout(() => {
          window.location.href = "/api/login";
        }, 500);
        return;
      }
      // Handle scrub failure (422): the scrub-results dialog takes over.
      if (error.status === 422 && error.scrubResult) {
        setShowDenialPrediction(false);
        setPreSubmitClaimId(null);
        setSubmitError(null);
        invalidateClaims();
        setScrubErrors(error.scrubResult.errors || []);
        setScrubWarnings(error.scrubResult.warnings || []);
        setShowScrubResults(true);

        // If held for authorization, prompt the user
        if (error.scrubResult.holdReason === 'Authorization Pending') {
          toast({
            title: "Authorization Required",
            description: "This payer requires prior authorization. Enter the auth number to release the hold.",
            variant: "destructive",
          });
        } else {
          toast({
            title: "Claim Scrub Failed",
            description: `${error.scrubResult.errors?.length || 0} issue(s) must be resolved before submission`,
            variant: "destructive",
          });
        }
        return;
      }
      // Any other refusal (e.g. the demo-practice firewall, a co-sign
      // requirement): keep the risk dialog open and show the server's own
      // message in it, as well as in a toast. Demo pass 2026-11-19: the 400
      // was answered but the dialog had already closed and nothing visible
      // explained why the claim stayed Draft.
      const message = apiErrorMessage(error, "Failed to submit claim");
      setSubmitError(message);
      toast({
        title: "Claim was not submitted",
        description: message,
        variant: "destructive",
      });
    },
  });

  const enterAuthorizationMutation = useMutation({
    mutationFn: async ({ claimId, authorizationNumber }: { claimId: number; authorizationNumber: string }) => {
      const response = await apiRequest("PATCH", `/api/claims/${claimId}/authorization`, { authorizationNumber });
      return response.json();
    },
    onSuccess: (data) => {
      invalidateClaims();
      toast({
        title: "Authorization Saved",
        description: data.message,
      });
      setShowAuthDialog(false);
      setAuthNumber("");
      setAuthClaimId(null);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error?.message || "Failed to save authorization",
        variant: "destructive",
      });
    },
  });

  const batchSubmitClaims = async (claimIds: number[]) => {
    setBatchSubmitting(true);
    setBatchProgress({ show: true, total: claimIds.length, succeeded: 0, failed: 0, errors: [], results: [] });
    try {
      const response = await apiRequest("POST", "/api/claims/batch-submit", { claimIds });
      const data = await response.json();
      setBatchProgress({
        show: true,
        total: data.summary.total,
        succeeded: data.summary.succeeded,
        failed: data.summary.failed,
        errors: data.errors || [],
        results: data.results || [],
      });
      invalidateClaims();
      setSelectedClaimIds(new Set());
      toast({
        title: "Batch Submission Complete",
        description: data.message,
        variant: data.summary.failed > 0 ? "destructive" : "default",
      });
    } catch (error: any) {
      if (isUnauthorizedError(error)) {
        toast({ title: "Unauthorized", description: "You are logged out. Logging in again...", variant: "destructive" });
        setTimeout(() => { window.location.href = "/api/login"; }, 500);
        return;
      }
      setBatchProgress(prev => ({ ...prev, show: false }));
      toast({
        title: "Error",
        description: error.message || "Failed to submit claims batch",
        variant: "destructive",
      });
    } finally {
      setBatchSubmitting(false);
    }
  };

  const checkStatusMutation = useMutation({
    mutationFn: async (claimId: number) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/check-status`, {});
      return response.json();
    },
    onSuccess: (data) => {
      invalidateClaims();
      if (data.statusResult) {
        const status = data.statusResult.status;
        toast({
          title: "Status Updated",
          description: status === 'paid'
            ? `Claim paid: $${data.statusResult.paidAmount?.toFixed(2) || '0.00'}`
            : status === 'denied'
            ? `Claim denied: ${data.statusResult.denialReason || 'No reason provided'}`
            : `Claim status: ${status}`,
        });
      } else {
        toast({
          title: "Status Check",
          description: data.message,
        });
      }
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to check claim status",
        variant: "destructive",
      });
    },
  });

  const markPaidMutation = useMutation({
    mutationFn: async ({ claimId, paidAmount }: { claimId: number; paidAmount: string }) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/paid`, { paidAmount: parseFloat(paidAmount) });
      return response.json();
    },
    onSuccess: () => {
      invalidateClaims();
      toast({
        title: "Success",
        description: "Claim marked as paid",
      });
      setShowPayDialog(false);
      setPaidAmount("");
      setSelectedClaim(null);
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to mark claim as paid",
        variant: "destructive",
      });
    },
  });

  const submitSecondaryMutation = useMutation({
    mutationFn: async (claimId: number) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/submit-secondary`, {});
      return response.json();
    },
    onSuccess: (data) => {
      invalidateClaims();
      toast({
        title: "Secondary Claim Created",
        description: `Secondary claim ${data.claim?.claimNumber || ''} created for $${parseFloat(data.claim?.totalAmount || '0').toFixed(2)}`,
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error?.message || "Failed to create secondary claim",
        variant: "destructive",
      });
    },
  });

  // Reopen & Resubmit — denied/rejected claim back to draft so the biller can
  // fix what was wrong (missing PA, bad modifier, etc.). Next submit goes out
  // as a replacement (837P claimFrequencyCode=7), not a duplicate.
  const reopenClaimMutation = useMutation({
    mutationFn: async ({ claimId, reason }: { claimId: number; reason: string }) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/reopen`, { reason });
      return response.json();
    },
    onSuccess: () => {
      invalidateClaims();
      toast({
        title: "Claim reopened",
        description:
          "Moved back to draft. Update the field you're fixing (e.g. enter the new authorization number), then click Submit. It will go out as a replacement claim.",
      });
      setReopeningClaim(null);
      setReopenReason('');
    },
    onError: (err: any) => {
      toast({
        title: "Couldn't reopen claim",
        description: err?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  // Void: close a sent claim that should no longer be worked. A status in
  // this system only; nothing goes to the payer.
  const voidClaimMutation = useMutation({
    mutationFn: async ({ claimId, reason }: { claimId: number; reason: string }) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/void`, { reason });
      return response.json();
    },
    onSuccess: () => {
      invalidateClaims();
      toast({
        title: "Claim voided",
        description: "It no longer counts toward open balances or rates. Nothing was sent to the payer.",
      });
      setVoidingClaim(null);
      setVoidReason('');
    },
    onError: (err: any) => {
      toast({
        title: "Couldn't void claim",
        description: err?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const denyClaimMutation = useMutation({
    mutationFn: async ({ claimId, denialReason }: { claimId: number; denialReason: string }) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/deny`, { denialReason });
      return response.json();
    },
    onSuccess: (data) => {
      invalidateClaims();
      if (data.appealGenerated) {
        toast({
          title: "Claim Denied - AI Appeal Generated",
          description: `Success probability: ${data.appeal?.successProbability}%`,
        });
      } else {
        toast({
          title: "Success",
          description: "Claim marked as denied",
        });
      }
      setShowDenyDialog(false);
      setDenialReason("");
      setSelectedClaim(null);
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to deny claim",
        variant: "destructive",
      });
    },
  });

  // Fetch line items for a claim
  const fetchLineItems = async (claimId: number) => {
    setLoadingLineItems(true);
    try {
      const response = await apiRequest("GET", `/api/claims/${claimId}/line-items`);
      const data = await response.json();
      setClaimLineItems(data);
    } catch (error) {
      console.error('Error fetching line items:', error);
      setClaimLineItems([]);
    }
    setLoadingLineItems(false);
  };

  // Fetch appeals for a claim
  const fetchAppeals = async (claimId: number) => {
    setLoadingAppeals(true);
    try {
      const response = await apiRequest("GET", `/api/claims/${claimId}/appeals`);
      const data = await response.json();
      setClaimAppeals(data);
    } catch (error) {
      console.error('Error fetching appeals:', error);
      setClaimAppeals([]);
    }
    setLoadingAppeals(false);
  };

  // Predict denial risk for a claim
  const predictDenialRisk = async (claimId: number) => {
    setPredictingDenial(true);
    try {
      const response = await apiRequest("POST", `/api/claims/${claimId}/predict-denial`);
      const data = await response.json();
      setDenialPredictionResult(data);
      setShowDenialPrediction(true);
      // Refresh claims to pick up stored prediction
      invalidateClaims();
      toast({
        title: "Denial Risk Analysis Complete",
        description: `Risk score: ${data.riskScore}/100 (${data.riskLevel})`,
        variant: data.riskLevel === "high" ? "destructive" : "default",
      });
    } catch (error: any) {
      if (isUnauthorizedError(error)) {
        toast({ title: "Unauthorized", description: "You are logged out. Logging in again...", variant: "destructive" });
        setTimeout(() => { window.location.href = "/api/login"; }, 500);
        return;
      }
      toast({
        title: "Error",
        description: error.message || "Failed to predict denial risk",
        variant: "destructive",
      });
    } finally {
      setPredictingDenial(false);
    }
  };

  // Mark appeal as sent
  const markAppealSentMutation = useMutation({
    mutationFn: async ({ claimId, appealId }: { claimId: number; appealId: number }) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/appeals/${appealId}/sent`);
      return response.json();
    },
    onSuccess: () => {
      toast({ title: "Success", description: "Appeal marked as sent" });
      if (selectedClaim) fetchAppeals(selectedClaim.id);
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to update appeal", variant: "destructive" });
    },
  });

  // Mark appeal as completed
  const markAppealCompletedMutation = useMutation({
    mutationFn: async ({ claimId, appealId }: { claimId: number; appealId: number }) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/appeals/${appealId}/completed`);
      return response.json();
    },
    onSuccess: () => {
      toast({ title: "Success", description: "Appeal marked as completed (won)" });
      if (selectedClaim) fetchAppeals(selectedClaim.id);
      invalidateClaims();
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to update appeal", variant: "destructive" });
    },
  });

  // Mark appeal as failed
  const markAppealFailedMutation = useMutation({
    mutationFn: async ({ claimId, appealId }: { claimId: number; appealId: number }) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/appeals/${appealId}/failed`);
      return response.json();
    },
    onSuccess: () => {
      toast({ title: "Appeal Failed", description: "Appeal marked as unsuccessful", variant: "destructive" });
      if (selectedClaim) fetchAppeals(selectedClaim.id);
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to update appeal", variant: "destructive" });
    },
  });

  // Regenerate appeal
  const regenerateAppealMutation = useMutation({
    mutationFn: async (claimId: number) => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/regenerate-appeal`);
      return response.json();
    },
    onSuccess: () => {
      toast({ title: "Success", description: "New appeal generated" });
      if (selectedClaim) fetchAppeals(selectedClaim.id);
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to regenerate appeal", variant: "destructive" });
    },
  });

  // Copy appeal letter to clipboard
  const copyAppealLetter = (letter: string) => {
    navigator.clipboard.writeText(letter);
    toast({ title: "Copied", description: "Appeal letter copied to clipboard" });
  };

  if (isLoading || claimsLoading) {
    return (
      <div className="p-4 pt-16 pb-20 md:p-6 md:pt-6 md:pb-6 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <div className="h-8 w-40 bg-muted animate-pulse rounded" />
            <div className="h-4 w-64 bg-muted animate-pulse rounded mt-2" />
          </div>
          <div className="h-10 w-32 bg-muted animate-pulse rounded" />
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="border rounded-lg p-4 space-y-2">
              <div className="h-4 w-20 bg-muted animate-pulse rounded" />
              <div className="h-7 w-16 bg-muted animate-pulse rounded" />
            </div>
          ))}
        </div>
        <div className="border rounded-lg">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="flex items-center justify-between p-4 border-b last:border-b-0">
              <div className="flex items-center space-x-3">
                <div className="h-4 w-4 bg-muted animate-pulse rounded-full" />
                <div>
                  <div className="h-4 w-24 bg-muted animate-pulse rounded mb-1" />
                  <div className="h-3 w-36 bg-muted animate-pulse rounded" />
                </div>
              </div>
              <div className="h-6 w-16 bg-muted animate-pulse rounded-full" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return null;
  }

  const getClaimStatusIcon = (status: string) => {
    switch (status) {
      case 'paid':
        return <CheckCircle className="w-4 h-4 text-green-500" />;
      case 'submitted':
        return <Clock className="w-4 h-4 text-yellow-500" />;
      case 'held':
        return <ShieldAlert className="w-4 h-4 text-orange-500" />;
      case 'denied':
        return <XCircle className="w-4 h-4 text-red-500" />;
      case 'voided':
        return <Ban className="w-4 h-4 text-slate-400" />;
      default:
        return <AlertCircle className="w-4 h-4 text-slate-500" />;
    }
  };

  const getStatusBadge = (status: string) => {
    const styles: Record<string, string> = {
      draft: 'bg-slate-100 text-slate-700 hover:bg-slate-100',
      held: 'bg-orange-100 text-orange-700 hover:bg-orange-100',
      submitted: 'bg-yellow-100 text-yellow-700 hover:bg-yellow-100',
      paid: 'bg-green-100 text-green-700 hover:bg-green-100',
      denied: 'bg-red-100 text-red-700 hover:bg-red-100',
      rejected: 'bg-amber-100 text-amber-800 hover:bg-amber-100',
      voided: 'bg-slate-200 text-slate-600 hover:bg-slate-200',
    };
    return styles[status] || styles.draft;
  };

  // 277CA category codes we treat as "front desk must fix before resubmission."
  // A7 = Rejected for invalid data, A8 = Rejected for relational field error,
  // A3 = Returned as unprocessable, E3 = Relational data error (our submission).
  const FIXABLE_REJECTION_CODES = new Set(['A7', 'A8', 'A3', 'E3']);
  const isFixableRejection = (claim: any): boolean => {
    const code = claim.clearinghouseStatus;
    return FIXABLE_REJECTION_CODES.has(code);
  };
  // Human-readable detail pulled from the payer response (falls back to our
  // label table via statusCategoryValue, then to the raw denial reason).
  const clearinghouseDetail = (claim: any): string | null =>
    claim.clearinghouseStatusValue || claim.denialReason || null;

  const getAiScoreColor = (score: number) => {
    if (score >= 80) return 'text-green-600 bg-green-50';
    if (score >= 60) return 'text-yellow-600 bg-yellow-50';
    return 'text-red-600 bg-red-50';
  };

  const getDenialRiskColor = (score: number) => {
    if (score < 30) return { bg: 'bg-green-500', text: 'text-green-700', light: 'bg-green-50 border-green-200' };
    if (score < 70) return { bg: 'bg-yellow-500', text: 'text-yellow-700', light: 'bg-yellow-50 border-yellow-200' };
    return { bg: 'bg-red-500', text: 'text-red-700', light: 'bg-red-50 border-red-200' };
  };

  const getSeverityIcon = (severity: string) => {
    switch (severity) {
      case 'critical':
        return <XCircle className="w-4 h-4 text-red-600 flex-shrink-0" />;
      case 'high':
        return <CircleAlert className="w-4 h-4 text-orange-500 flex-shrink-0" />;
      case 'medium':
        return <TriangleAlert className="w-4 h-4 text-yellow-500 flex-shrink-0" />;
      default:
        return <Info className="w-4 h-4 text-blue-500 flex-shrink-0" />;
    }
  };

  const getSeverityBadgeColor = (severity: string) => {
    switch (severity) {
      case 'critical':
        return 'bg-red-100 text-red-800 border-red-200';
      case 'high':
        return 'bg-orange-100 text-orange-800 border-orange-200';
      case 'medium':
        return 'bg-yellow-100 text-yellow-800 border-yellow-200';
      default:
        return 'bg-blue-100 text-blue-800 border-blue-200';
    }
  };

  // The server already applied status + search, so this page's rows are the
  // filtered result set for the current page.
  const filteredClaims = claims || [];

  // Stat tiles come from the practice-wide summary endpoint (all claims), not
  // the current page.
  const stats = {
    total: claimsSummary?.total || 0,
    draft: claimsSummary?.draft || 0,
    submitted: claimsSummary?.submitted || 0,
    paid: claimsSummary?.paid || 0,
    denied: claimsSummary?.denied || 0,
    transmitted: claimsSummary?.transmitted || 0,
    transmittedPaid: claimsSummary?.transmittedPaid || 0,
    totalAmount: claimsSummary?.totalAmount || 0,
    paidAmount: claimsSummary?.paidAmount || 0,
    pendingAmount: claimsSummary?.pendingAmount || 0,
  };

  // While the patient / payer lists are still loading (right after a deploy
  // the first render has claims but not patients yet), show a placeholder
  // rather than "Unknown", which reads as a data problem.
  const getPatientName = (patientId: number) => {
    if (!patients) return '…';
    const patient = patients.find(p => p.id === patientId);
    return patient ? `${patient.firstName} ${patient.lastName}` : 'Unknown';
  };

  // Non-blocking heads-up when submitting a claim for an archived patient
  // (QA 2026-11-18). Archive hides the patient from pickers and blocks NEW
  // claims; an existing draft is still legitimate billing for past services
  // and must go out, so this only tells the biller what they are looking at.
  const notifyIfPatientArchived = (patientId: number) => {
    const patient = patients?.find(p => p.id === patientId);
    if (patient?.archivedAt) {
      toast({
        title: "This patient is archived",
        description: `${patient.firstName} ${patient.lastName} is archived. The claim will still be submitted.`,
      });
    }
  };

  const getInsuranceName = (insuranceId: number) => {
    if (!insurances) return '…';
    const insurance = insurances.find(i => i.id === insuranceId);
    return insurance?.name || 'Unknown';
  };

  const onSubmit = (data: ClaimFormData) => {
    if (!newClaimDateOfService) {
      toast({
        title: "Date of service is required",
        description:
          "Enter the date the session actually happened. Leaving it blank files the claim dated today.",
        variant: "destructive",
      });
      return;
    }
    if (newClaimDateOfService > new Date().toISOString().split('T')[0]) {
      // A future date of service is never legitimate on a claim and payers
      // reject it outright.
      toast({
        title: "Date of service can't be in the future",
        description: "Claims can only be filed for sessions that have already happened.",
        variant: "destructive",
      });
      return;
    }
    // Every billed line needs a diagnosis. A payer cannot adjudicate a
    // procedure without knowing what it treated: the 837P carries diagnosis
    // pointers per service line, and a line with none is denied outright.
    // The field was labelled "optional", which it never was.
    const linesMissingDiagnosis = newClaimLineItems
      .filter((item) => item.cptCodeId && !item.icd10CodeId)
      .map((item) => {
        const cpt = cptCodes?.find((c: any) => c.id === parseInt(item.cptCodeId));
        return cpt?.code || 'a code';
      });
    if (linesMissingDiagnosis.length > 0) {
      toast({
        title: "Add a diagnosis",
        description: `${linesMissingDiagnosis.join(', ')} ${
          linesMissingDiagnosis.length === 1 ? 'has' : 'have'
        } no ICD-10 diagnosis. Payers deny a procedure with nothing to justify it.`,
        variant: "destructive",
      });
      return;
    }
    if (!newClaimLineItems.some((item) => item.cptCodeId)) {
      toast({
        title: "Add a CPT code",
        description:
          "A claim needs at least one procedure code — there's nothing to bill without one.",
        variant: "destructive",
      });
      return;
    }
    if (unpricedClaimCodes.length > 0) {
      toast({
        title: "Set a charge first",
        description: `No charge is set for ${unpricedClaimCodes.join(', ')}. Add it under Insurance Rates → Your Charges.`,
        variant: "destructive",
      });
      return;
    }
    createClaimMutation.mutate(data);
  };

  // Batch selection helpers.
  //
  // Selection spans pages: the row checkbox only renders on draft claims, so
  // every id in selectedClaimIds is a draft. With server pagination the current
  // page is NOT the full working set, so select-all and submit operate on the
  // practice-wide draft population (via ?all=1&status=draft) and on the whole
  // selection — never scoped to the visible page (which silently dropped
  // off-page selections at submit time).
  const draftTotal = claimsSummary?.draft ?? 0;
  const selectedCount = selectedClaimIds.size;
  const allDraftSelected = draftTotal > 0 && selectedCount >= draftTotal;
  const someDraftSelected = selectedCount > 0;

  const toggleClaimSelection = (claimId: number) => {
    setSelectedClaimIds(prev => {
      const next = new Set(prev);
      if (next.has(claimId)) {
        next.delete(claimId);
      } else {
        next.add(claimId);
      }
      return next;
    });
  };

  const toggleSelectAllDraft = async () => {
    if (allDraftSelected) {
      setSelectedClaimIds(new Set());
      return;
    }
    try {
      // Fetch EVERY draft in the practice (across all pages), then select them.
      const res = await apiRequest("GET", `/api/claims?practiceId=${practiceId}&all=1&status=draft`);
      const drafts: Claim[] = await res.json();
      setSelectedClaimIds(new Set(drafts.map(c => c.id)));
    } catch {
      toast({ title: "Selection Failed", description: "Could not select all drafts. Please try again.", variant: "destructive" });
    }
  };

  const handleBatchSubmit = () => {
    // Every selected id is a draft (checkboxes only appear on drafts), so submit
    // the whole selection — do not intersect with the current page.
    const ids = Array.from(selectedClaimIds);
    if (ids.length === 0) {
      toast({ title: "No Draft Claims Selected", description: "Select draft claims to submit", variant: "destructive" });
      return;
    }
    batchSubmitClaims(ids);
  };

  const handleViewClaim = (claim: Claim) => {
    setSelectedClaim(claim);
    setShowDetailDialog(true);
    setShowAppealLetter(false);
    // Always fetch line items
    fetchLineItems(claim.id);
    // Fetch appeals for denied claims
    if (claim.status === 'denied') {
      fetchAppeals(claim.id);
    } else {
      setClaimAppeals([]);
    }
  };
  handleViewClaimRef.current = handleViewClaim;

  const handleMarkPaid = (claim: Claim) => {
    setSelectedClaim(claim);
    setPaidAmount(claim.totalAmount);
    setShowPayDialog(true);
  };

  const handleDenyClaim = (claim: Claim) => {
    setSelectedClaim(claim);
    setShowDenyDialog(true);
  };

  return (
    <div className="p-4 pt-16 pb-20 md:p-6 md:pt-6 md:pb-6">
      {isDemoPractice && (
        <Alert className="mb-4" data-testid="alert-demo-practice">
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Demo practice — submissions are simulated</AlertTitle>
          <AlertDescription>
            Submit runs the same checks as a real claim and then records a simulated clearinghouse
            acceptance here, so you can try the submit, denial and appeal flows. Nothing is sent to a
            clearinghouse or payer.
          </AlertDescription>
        </Alert>
      )}
      {isSandboxMode && (
        <Alert variant="destructive" className="mb-4" data-testid="alert-sandbox-mode">
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Sandbox Mode — claims are not being transmitted</AlertTitle>
          <AlertDescription>
            Submitting records the claim here but sends nothing to the clearinghouse or the
            payer. Switch to Live Mode in{" "}
            <Link href="/settings" className="underline font-medium">
              Settings → Clearinghouse
            </Link>{" "}
            before filing real claims.
          </AlertDescription>
        </Alert>
      )}
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4 md:mb-6">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-foreground">Claims Management</h1>
          <p className="text-sm md:text-base text-muted-foreground">Create, track, and manage insurance claims</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            className="min-h-[44px] whitespace-nowrap text-xs md:text-sm"
            disabled={exporting}
            data-testid="button-export-claims"
            onClick={async () => {
              if (exporting) return;
              setExporting(true);
              try {
                // Export ALL rows matching the current filters, not just the
                // visible page — the `all=1` path returns every match.
                const exportUrl =
                  `/api/claims?practiceId=${practiceId}&all=1` +
                  (statusFilter && statusFilter !== 'all' ? `&status=${encodeURIComponent(statusFilter)}` : '') +
                  (debouncedSearch ? `&search=${encodeURIComponent(debouncedSearch)}` : '');
                const res = await apiRequest("GET", exportUrl);
                const allMatching: Claim[] = await res.json();
                if (!allMatching || allMatching.length === 0) {
                  toast({ title: "No Claims", description: "No claims to export with current filters.", variant: "destructive" });
                  return;
                }
                const rows = allMatching.map((c) => ({
                  claimNumber: c.claimNumber,
                  patient: getPatientName(c.patientId),
                  insurance: getInsuranceName(c.insuranceId),
                  status: c.status,
                  totalAmount: c.totalAmount,
                  submittedAmount: c.submittedAmount || "",
                  paidAmount: c.paidAmount || "",
                  createdAt: c.createdAt ? new Date(c.createdAt).toLocaleDateString() : "",
                  submittedAt: c.submittedAt ? new Date(c.submittedAt).toLocaleDateString() : "",
                  paidAt: c.paidAt ? new Date(c.paidAt).toLocaleDateString() : "",
                  denialReason: c.denialReason || "",
                  billingOrder: c.billingOrder || "primary",
                }));
                exportToCsv(`claims-export-${new Date().toISOString().split("T")[0]}.csv`, rows);
                toast({ title: "Export Complete", description: `Exported ${rows.length} claims to CSV.` });
              } catch {
                toast({ title: "Export Failed", description: "Could not export claims. Please try again.", variant: "destructive" });
              } finally {
                setExporting(false);
              }
            }}
          >
            {exporting ? <Loader2 className="w-4 h-4 mr-1 md:mr-2 animate-spin" /> : <Download className="w-4 h-4 mr-1 md:mr-2" />}
            <span className="hidden sm:inline">{exporting ? "Exporting…" : "Export Claims"}</span>
            <span className="sm:hidden">{exporting ? "Exporting…" : "Export"}</span>
          </Button>
          <Button variant="outline" onClick={() => setShowSessionsDialog(true)} className="min-h-[44px] whitespace-nowrap text-xs md:text-sm">
            <FileText className="w-4 h-4 mr-1 md:mr-2" />
            <span className="hidden sm:inline">Generate from Session</span>
            <span className="sm:hidden">From Session</span>
          </Button>
          <Button variant="outline" onClick={() => setShowSuperbillDialog(true)} className="min-h-[44px] whitespace-nowrap text-xs md:text-sm">
            <DollarSign className="w-4 h-4 mr-1 md:mr-2" />
            Superbill
          </Button>
          <Dialog open={showCreateDialog} onOpenChange={setShowCreateDialog}>
            <DialogTrigger asChild>
              <Button className="min-h-[44px] whitespace-nowrap text-xs md:text-sm">
                <Plus className="w-4 h-4 mr-1 md:mr-2" />
                New Claim
              </Button>
            </DialogTrigger>
          <DialogContent className="sm:max-w-[425px] max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Create New Claim</DialogTitle>
              <DialogDescription>
                Create a new insurance claim with AI-powered review
              </DialogDescription>
            </DialogHeader>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                <FormField
                  control={form.control}
                  name="patientId"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Patient</FormLabel>
                      <FormControl>
                        <Popover open={claimPatientSearchOpen} onOpenChange={setClaimPatientSearchOpen}>
                          <PopoverTrigger asChild>
                            <Button
                              variant="outline"
                              role="combobox"
                              aria-expanded={claimPatientSearchOpen}
                              className="w-full justify-between font-normal"
                            >
                              {field.value
                                ? (() => {
                                    const p = patients?.find((p: any) => String(p.id) === field.value);
                                    return p ? `${p.firstName} ${p.lastName}` : "Select patient";
                                  })()
                                : "Search patient..."}
                              <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                            <Command>
                              <CommandInput
                                placeholder="Type a name to search..."
                                value={claimPatientSearch}
                                onValueChange={setClaimPatientSearch}
                              />
                              <CommandList>
                                <CommandEmpty>
                                  <p className="text-sm text-muted-foreground py-2">No patient found.</p>
                                </CommandEmpty>
                                <CommandGroup>
                                  {pickablePatients.map((p: any) => (
                                    <CommandItem
                                      key={p.id}
                                      value={`${p.firstName} ${p.lastName}`}
                                      onSelect={() => {
                                        field.onChange(p.id.toString());
                                        // Reviewer fix: "Insurance gets updated in patient intake
                                        // but doesn't auto-populate into claim details." Look up
                                        // the patient's recorded insurance provider in the payer
                                        // catalog and pre-select the matching insuranceId so the
                                        // user doesn't have to remember to re-pick it. Case-
                                        // insensitive name match; falls back to leaving the field
                                        // blank if no match (a warning renders under the dropdown).
                                        const providerName = (p.insuranceProvider || '').trim().toLowerCase();
                                        if (providerName && insurances) {
                                          const match = (insurances as any[]).find(
                                            (ins) => (ins.name || '').trim().toLowerCase() === providerName,
                                          );
                                          if (match) {
                                            form.setValue('insuranceId', match.id.toString(), { shouldDirty: true });
                                          } else {
                                            form.setValue('insuranceId', '', { shouldDirty: true });
                                          }
                                        }
                                        setClaimPatientSearchOpen(false);
                                      }}
                                    >
                                      <Check
                                        className={`mr-2 h-4 w-4 ${
                                          field.value === String(p.id) ? "opacity-100" : "opacity-0"
                                        }`}
                                      />
                                      {p.firstName} {p.lastName}
                                    </CommandItem>
                                  ))}
                                </CommandGroup>
                              </CommandList>
                            </Command>
                          </PopoverContent>
                        </Popover>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="insuranceId"
                  render={({ field }) => {
                    // Inline diagnostic: when the chosen patient has an
                    // insurance string on file but no matching row in the
                    // payer catalog, the auto-populate above can't help and
                    // the user has to either add the payer or leave the
                    // claim insurance-less (which will fail the scrubber).
                    const selectedPatient = (patients as any[] | undefined)?.find(
                      (p) => String(p.id) === String(form.watch('patientId')),
                    );
                    const patientProvider = (selectedPatient?.insuranceProvider || '').trim();
                    const catalogMatch = patientProvider && (insurances as any[] | undefined)?.find(
                      (ins) => (ins.name || '').trim().toLowerCase() === patientProvider.toLowerCase(),
                    );
                    const showMissingPayerWarning = !!patientProvider && !catalogMatch;
                    return (
                      <FormItem>
                        <FormLabel>Insurance Provider</FormLabel>
                        <FormControl>
                          <Select onValueChange={field.onChange} value={field.value}>
                            <SelectTrigger>
                              <SelectValue placeholder="Select insurance" />
                            </SelectTrigger>
                            <SelectContent>
                              {insurances?.map((insurance) => (
                                <SelectItem key={insurance.id} value={insurance.id.toString()}>
                                  {insurance.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </FormControl>
                        {showMissingPayerWarning && (
                          <div className="text-xs text-amber-700 mt-1" data-testid="warning-payer-not-in-catalog">
                            Patient's insurance "<strong>{patientProvider}</strong>" isn't in your payer list.
                            {/* This used to say "add it under Payer Management", which was a dead
                                end — that page manages credentials, and nothing in the product
                                could add a payer at all. */}
                            <Button
                              type="button"
                              variant="link"
                              className="h-auto p-0 ml-1 text-xs text-amber-800 underline"
                              onClick={() => setAddPayerFor(patientProvider)}
                              data-testid="button-add-missing-payer"
                            >
                              Add {patientProvider}
                            </Button>
                          </div>
                        )}
                        <FormMessage />
                      </FormItem>
                    );
                  }}
                />

                {/* Date of service. Required on the 837P and NOT safe to
                    default silently: an unset date became "today", which files
                    the wrong service date on a real claim. */}
                <div className="space-y-2">
                  <Label htmlFor="claim-date-of-service">Date of Service</Label>
                  <Input
                    id="claim-date-of-service"
                    type="date"
                    value={newClaimDateOfService}
                    max={new Date().toISOString().split('T')[0]}
                    onChange={(e) => setNewClaimDateOfService(e.target.value)}
                    data-testid="input-claim-date-of-service"
                  />
                  <p className="text-xs text-muted-foreground">
                    The date the session actually happened — not today's date, unless the
                    session was today.
                  </p>
                </div>

                {/* CPT line items. The claim total is derived from these
                    rather than typed — the server recomputes it from the
                    attached codes anyway, so a hand-entered figure could
                    only ever disagree with what is actually billed. */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>CPT Codes</Label>
                    <Button type="button" variant="outline" size="sm" onClick={addClaimLineItem}>
                      <Plus className="w-4 h-4 mr-1" />
                      Add Code
                    </Button>
                  </div>

                  <div className="space-y-2">
                    {newClaimLineItems.map((item, index) => (
                      <div key={index} className="p-3 bg-slate-50 rounded-lg space-y-2">
                        <div className="flex items-center gap-2">
                          <div className="flex-1 min-w-0">
                            <Select
                              value={item.cptCodeId}
                              onValueChange={(value) => updateClaimLineItem(index, 'cptCodeId', value)}
                            >
                              <SelectTrigger data-testid={`select-claim-cpt-${index}`}>
                                <SelectValue placeholder="Select CPT code" />
                              </SelectTrigger>
                              <SelectContent>
                                {cptCodes?.map((cpt) => (
                                  <SelectItem key={cpt.id} value={cpt.id.toString()}>
                                    {cpt.code} - {cpt.description}{cpt.baseRate ? ` ($${cpt.baseRate})` : " — no charge set"}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="w-16 shrink-0">
                            <Input
                              type="number"
                              min="1"
                              value={item.units}
                              onChange={(e) =>
                                updateClaimLineItem(index, 'units', parseInt(e.target.value) || 1)
                              }
                              aria-label="Units"
                            />
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="shrink-0"
                            onClick={() => removeClaimLineItem(index)}
                            disabled={newClaimLineItems.length === 1}
                            aria-label="Remove code"
                          >
                            <XCircle className="w-4 h-4 text-red-500" />
                          </Button>
                        </div>

                        <div className="flex items-center gap-2">
                          <div className="flex-1 min-w-0">
                            <Icd10Combobox
                              codes={icd10Codes ?? []}
                              value={item.icd10CodeId || ""}
                              onChange={(id) => updateClaimLineItem(index, 'icd10CodeId', id || undefined)}
                              testId={`select-claim-icd-${index}`}
                            />
                          </div>
                          <span className="w-20 text-right text-sm font-medium shrink-0">
                            ${lineItemAmount(item.cptCodeId, item.units).toFixed(2)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>

                  {unpricedClaimCodes.length > 0 && (
                    <p className="text-xs text-amber-700" data-testid="warning-no-charge-set">
                      No charge is set for {unpricedClaimCodes.join(', ')}. Set it under
                      Insurance Rates → Your Charges before billing.
                    </p>
                  )}

                  <div className="flex justify-between items-center pt-2 border-t">
                    <span className="text-sm font-medium">Total</span>
                    <span className="text-lg font-bold" data-testid="text-claim-total">
                      ${calculateClaimTotal().toFixed(2)}
                    </span>
                  </div>
                </div>

                <div className="flex justify-end space-x-2 pt-4">
                  <Button type="button" variant="outline" onClick={() => setShowCreateDialog(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" disabled={createClaimMutation.isPending}>
                    {createClaimMutation.isPending ? "Creating..." : "Create Claim"}
                  </Button>
                </div>
              </form>
            </Form>
          </DialogContent>
        </Dialog>
        </div>
      </div>

      {/* Generate Claim from Session Dialog */}
      <Dialog open={showSessionsDialog} onOpenChange={setShowSessionsDialog}>
        <DialogContent className="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Generate Claim from Session</DialogTitle>
            <DialogDescription>
              Select a completed session to automatically generate a claim
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {sessionsLoading ? (
              <div className="text-center py-8">
                <div className="animate-spin w-8 h-8 border-4 border-primary border-t-transparent rounded-full mx-auto" />
                <p className="text-muted-foreground mt-2">Loading sessions...</p>
              </div>
            ) : unbilledSessions && unbilledSessions.length > 0 ? (
              <div className="space-y-3 max-h-[400px] overflow-y-auto">
                {unbilledSessions.map((session: any) => (
                  <Card key={session.id} className="cursor-pointer hover:border-blue-300 transition-colors">
                    <CardContent className="p-4">
                      <div className="flex items-center justify-between">
                        <div className="flex-1">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-medium">
                              {session.patient?.firstName} {session.patient?.lastName}
                            </span>
                            <Badge variant="outline" className="text-xs">
                              {formatDateOnly(session.sessionDate)}
                            </Badge>
                          </div>
                          <div className="text-sm text-muted-foreground">
                            <span className="font-mono bg-slate-100 px-1 rounded">
                              {session.cptCode?.code}
                            </span>
                            {" - "}
                            {session.cptCode?.description}
                          </div>
                          <div className="text-sm text-slate-500 mt-1">
                            {session.units || 1} unit(s) × ${session.cptCode?.baseRate || '0'} =
                            <span className="font-medium text-green-600 ml-1">
                              ${((session.units || 1) * parseFloat(session.cptCode?.baseRate || '0')).toFixed(2)}
                            </span>
                          </div>
                          {session.icd10Code && (
                            <div className="text-xs text-slate-400 mt-1">
                              Dx: {session.icd10Code.code} - {session.icd10Code.description}
                            </div>
                          )}
                        </div>
                        <div className="flex flex-col gap-2 ml-4">
                          <Select
                            value={selectedInsuranceForSession}
                            onValueChange={setSelectedInsuranceForSession}
                          >
                            <SelectTrigger className="w-[140px]">
                              <SelectValue placeholder="Insurance" />
                            </SelectTrigger>
                            <SelectContent>
                              {insurances?.map((ins: any) => (
                                <SelectItem key={ins.id} value={ins.id.toString()}>
                                  {ins.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Button
                            size="sm"
                            onClick={() => generateSuperbillMutation.mutate({
                              sessionId: session.id,
                              insuranceId: selectedInsuranceForSession ? parseInt(selectedInsuranceForSession) : undefined,
                            })}
                            disabled={generateSuperbillMutation.isPending}
                          >
                            {generateSuperbillMutation.isPending ? "Generating..." : "Generate"}
                          </Button>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            ) : (
              <div className="text-center py-8">
                <CheckCircle className="w-12 h-12 text-green-500 mx-auto mb-2" />
                <p className="text-muted-foreground">All sessions have been billed!</p>
                <p className="text-sm text-slate-400 mt-1">
                  Complete a new session to generate a claim
                </p>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Create Superbill Dialog */}
      <Dialog open={showSuperbillDialog} onOpenChange={setShowSuperbillDialog}>
        <DialogContent className="sm:max-w-[700px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Create Superbill</DialogTitle>
            <DialogDescription>
              An itemized receipt the patient submits to their insurer for out-of-network
              reimbursement. This does <strong>not</strong> file a claim — use New Claim to
              bill the payer directly.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {/* Patient and Insurance Selection */}
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Patient *</Label>
                <Popover open={superbillPatientSearchOpen} onOpenChange={setSuperbillPatientSearchOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      role="combobox"
                      aria-expanded={superbillPatientSearchOpen}
                      className="w-full justify-between font-normal"
                    >
                      {superbillPatient
                        ? (() => {
                            const p = patients?.find((p: any) => String(p.id) === superbillPatient);
                            return p ? `${p.firstName} ${p.lastName}` : "Select patient";
                          })()
                        : "Search patient..."}
                      <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                    <Command>
                      <CommandInput
                        placeholder="Type a name to search..."
                        value={superbillPatientSearch}
                        onValueChange={setSuperbillPatientSearch}
                      />
                      <CommandList>
                        <CommandEmpty>
                          <p className="text-sm text-muted-foreground py-2">No patient found.</p>
                        </CommandEmpty>
                        <CommandGroup>
                          {patients?.map((p: any) => (
                            <CommandItem
                              key={p.id}
                              value={`${p.firstName} ${p.lastName}`}
                              onSelect={() => {
                                setSuperbillPatient(String(p.id));
                                setSuperbillPatientSearchOpen(false);
                              }}
                            >
                              <Check
                                className={`mr-2 h-4 w-4 ${
                                  superbillPatient === String(p.id) ? "opacity-100" : "opacity-0"
                                }`}
                              />
                              {p.firstName} {p.lastName}
                            </CommandItem>
                          ))}
                        </CommandGroup>
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
              </div>
              <div>
                <Label>Insurance</Label>
                <Select value={superbillInsurance} onValueChange={setSuperbillInsurance}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select insurance (optional)" />
                  </SelectTrigger>
                  <SelectContent>
                    {insurances?.map((insurance) => (
                      <SelectItem key={insurance.id} value={insurance.id.toString()}>
                        {insurance.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div>
              <Label>Date of Service</Label>
              <Input
                type="date"
                value={superbillDate}
                onChange={(e) => setSuperbillDate(e.target.value)}
              />
            </div>

            {/* Line Items */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <Label>CPT Codes (Line Items)</Label>
                <Button type="button" variant="outline" size="sm" onClick={addLineItem}>
                  <Plus className="w-4 h-4 mr-1" />
                  Add Code
                </Button>
              </div>
              <div className="space-y-3">
                {superbillLineItems.map((item, index) => (
                  <div key={index} className="flex items-center gap-2 p-3 bg-slate-50 rounded-lg">
                    <div className="flex-1">
                      <Select
                        value={item.cptCodeId}
                        onValueChange={(value) => updateLineItem(index, 'cptCodeId', value)}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder="Select CPT code" />
                        </SelectTrigger>
                        <SelectContent>
                          {cptCodes?.map((cpt) => (
                            <SelectItem key={cpt.id} value={cpt.id.toString()}>
                              {cpt.code} - {cpt.description}{cpt.baseRate ? ` ($${cpt.baseRate})` : " — no charge set"}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="w-20">
                      <Input
                        type="number"
                        min="1"
                        value={item.units}
                        onChange={(e) => updateLineItem(index, 'units', parseInt(e.target.value) || 1)}
                        placeholder="Units"
                      />
                    </div>
                    <div className="flex-1">
                      <Select
                        value={item.icd10CodeId || ""}
                        onValueChange={(value) => updateLineItem(index, 'icd10CodeId', value || undefined)}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder="ICD-10 (optional)" />
                        </SelectTrigger>
                        <SelectContent>
                          {icd10Codes?.map((icd) => (
                            <SelectItem key={icd.id} value={icd.id.toString()}>
                              {icd.code} - {icd.description}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="w-24 text-right font-medium">
                      ${item.cptCodeId && cptCodes
                        ? ((cptCodes.find((c: any) => c.id === parseInt(item.cptCodeId))?.baseRate || 0) * item.units).toFixed(2)
                        : '0.00'}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => removeLineItem(index)}
                      disabled={superbillLineItems.length === 1}
                    >
                      <XCircle className="w-4 h-4 text-red-500" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>

            {/* Total */}
            <div className="flex justify-end items-center gap-4 p-4 bg-green-50 rounded-lg">
              <span className="font-medium text-slate-700">Total:</span>
              <span className="text-2xl font-bold text-green-600">
                ${calculateSuperbillTotal().toFixed(2)}
              </span>
            </div>

            {/* Actions */}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setShowSuperbillDialog(false)}>
                Cancel
              </Button>
              <Button
                onClick={handleCreateSuperbill}
                disabled={createSuperbillMutation.isPending}
              >
                {createSuperbillMutation.isPending ? "Creating..." : "Create Superbill"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <AiDisclaimerBanner />

      {/* Summary Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 md:gap-4 mb-4 md:mb-6">
        <Card>
          <CardContent className="p-3 md:p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs md:text-sm text-muted-foreground">Total Claims</p>
                <p className="text-xl md:text-2xl font-bold">{stats.total}</p>
              </div>
              <div className="p-2 bg-slate-100 rounded-lg">
                <FileText className="w-5 h-5 text-muted-foreground" />
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-3 md:p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs md:text-sm text-muted-foreground">Pending</p>
                <p className="text-xl md:text-2xl font-bold text-yellow-600">{stats.submitted}</p>
              </div>
              <div className="p-2 bg-yellow-100 rounded-lg">
                <Clock className="w-5 h-5 text-yellow-600" />
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-3 md:p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs md:text-sm text-muted-foreground">Paid Amount</p>
                <p className="text-lg md:text-2xl font-bold text-green-600">${stats.paidAmount.toFixed(2)}</p>
                <p className="text-[10px] md:text-xs text-muted-foreground">All time</p>
              </div>
              <div className="p-2 bg-green-100 rounded-lg">
                <DollarSign className="w-5 h-5 text-green-600" />
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-3 md:p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs md:text-sm text-muted-foreground">Paid Rate</p>
                <p className="text-xl md:text-2xl font-bold text-blue-600">
                  {stats.transmitted > 0 ? ((stats.transmittedPaid / stats.transmitted) * 100).toFixed(0) : 0}%
                </p>
                <p className="text-[10px] md:text-xs text-muted-foreground">currently paid, of sent claims</p>
              </div>
              <div className="p-2 bg-blue-100 rounded-lg">
                <TrendingUp className="w-5 h-5 text-blue-600" />
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Search and Filter - sticky on mobile */}
      <div className="sticky top-14 md:static z-20 bg-background -mx-4 px-4 py-2 md:mx-0 md:px-0 md:py-0 border-b md:border-b-0 border-border mb-3 md:mb-6">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 md:gap-4">
          <div className="flex-1 relative">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-slate-400 w-4 h-4" />
            <Input
              placeholder="Search claims..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-10 min-h-[44px]"
            />
          </div>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-full sm:w-44 min-h-[44px]">
              <SelectValue placeholder="Filter by status" />
            </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Status</SelectItem>
            <SelectItem value="draft">Draft ({stats.draft})</SelectItem>
            <SelectItem value="held">Held ({claimsSummary?.held || 0})</SelectItem>
            <SelectItem value="submitted">Submitted ({stats.submitted})</SelectItem>
            <SelectItem value="paid">Paid ({stats.paid})</SelectItem>
            <SelectItem value="denied">Denied ({stats.denied})</SelectItem>
            {(claimsSummary?.voided || 0) > 0 && (
              <SelectItem value="voided">Voided ({claimsSummary?.voided})</SelectItem>
            )}
          </SelectContent>
        </Select>
        </div>
      </div>

      {/* Batch Actions Bar - sticky at bottom on mobile when items selected */}
      {draftTotal > 0 && (
        <div className={`flex flex-wrap items-center gap-2 md:gap-4 mb-3 md:mb-4 p-3 bg-slate-50 rounded-lg border ${selectedClaimIds.size > 0 ? 'fixed bottom-16 md:bottom-auto left-4 right-4 md:static z-30 shadow-lg md:shadow-none' : ''}`}>
          <div className="flex items-center gap-2">
            <Checkbox
              id="select-all-draft"
              checked={allDraftSelected ? true : someDraftSelected ? "indeterminate" : false}
              onCheckedChange={toggleSelectAllDraft}
            />
            <Label htmlFor="select-all-draft" className="text-sm font-medium cursor-pointer">
              Select All Draft ({draftTotal})
            </Label>
          </div>
          {selectedClaimIds.size > 0 && (
            <>
              <span className="text-sm text-slate-500">
                {selectedClaimIds.size} claim{selectedClaimIds.size !== 1 ? 's' : ''} selected
              </span>
              <Button
                size="sm"
                onClick={handleBatchSubmit}
                disabled={batchSubmitting}
              >
                {batchSubmitting ? (
                  <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                ) : (
                  <Send className="w-4 h-4 mr-1" />
                )}
                Submit Selected ({selectedClaimIds.size})
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSelectedClaimIds(new Set())}
              >
                Clear Selection
              </Button>
            </>
          )}
        </div>
      )}

      {/* Batch Progress */}
      {batchProgress.show && (
        <Card className="mb-4">
          <CardContent className="p-4">
            <div className="flex items-center justify-between mb-2">
              <h4 className="font-semibold text-sm">Batch Submission Results</h4>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setBatchProgress(prev => ({ ...prev, show: false }))}
              >
                Dismiss
              </Button>
            </div>
            <Progress
              value={batchProgress.total > 0 ? ((batchProgress.succeeded + batchProgress.failed) / batchProgress.total) * 100 : 0}
              className="mb-3"
            />
            <div className="flex gap-4 text-sm">
              <span className="text-muted-foreground">Total: {batchProgress.total}</span>
              <span className="text-green-600">Succeeded: {batchProgress.succeeded}</span>
              <span className="text-red-600">Failed: {batchProgress.failed}</span>
            </div>
            {batchProgress.errors.length > 0 && (
              <div className="mt-3 space-y-1">
                <p className="text-sm font-medium text-red-700">Validation Errors:</p>
                {batchProgress.errors.map((err, idx) => (
                  <p key={idx} className="text-xs text-red-600">
                    Claim #{err.claimId}: {err.error}
                  </p>
                ))}
              </div>
            )}
            {batchProgress.results.filter(r => !r.success).length > 0 && (
              <div className="mt-3 space-y-1">
                <p className="text-sm font-medium text-red-700">Submission Errors:</p>
                {batchProgress.results.filter(r => !r.success).map((r, idx) => (
                  <p key={idx} className="text-xs text-red-600">
                    {r.claimNumber}: {r.error || 'Submission failed'}
                  </p>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Claims List */}
      <div className="space-y-3">
        {filteredClaims.length > 0 ? (
          filteredClaims.map((claim) => (
            <Card key={claim.id} className={`hover:shadow-md transition-shadow ${selectedClaimIds.has(claim.id) ? 'ring-2 ring-blue-300 bg-blue-50/30' : ''}`}>
              <CardContent className="p-4">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                  {/* Left: Claim Info */}
                  <div className="flex items-start gap-3">
                    {claim.status === 'draft' && (
                      <div className="flex items-center pt-1">
                        <Checkbox
                          checked={selectedClaimIds.has(claim.id)}
                          onCheckedChange={() => toggleClaimSelection(claim.id)}
                        />
                      </div>
                    )}
                    <div className="p-2 bg-slate-100 rounded-lg">
                      {getClaimStatusIcon(claim.status)}
                    </div>
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="font-semibold text-foreground">{claim.claimNumber}</h3>
                        <DemoBadge show={!!(claim as any).isDemo} />
                        <Badge variant="secondary" className={getStatusBadge(claim.status)}>
                          {claim.status.charAt(0).toUpperCase() + claim.status.slice(1)}
                        </Badge>
                        {isFixableRejection(claim) && (
                          <Badge
                            variant="outline"
                            className="bg-amber-50 text-amber-800 border-amber-300"
                            title={clearinghouseDetail(claim) || 'Claim rejected — review data and resubmit'}
                          >
                            ⚠ Fix Required
                          </Badge>
                        )}
                        {claim.billingOrder === 'secondary' && (
                          <Badge variant="outline" className="bg-purple-50 text-purple-700 border-purple-200">
                            Secondary
                          </Badge>
                        )}
                        {claim.billingOrder === 'primary' && claims?.some((c: Claim) => c.primaryClaimId === claim.id) && (
                          <Badge variant="outline" className="bg-blue-50 text-blue-700 border-blue-200">
                            Primary
                          </Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted-foreground mt-1">
                        {getPatientName(claim.patientId)}
                        {insurances?.find((i) => i.id === claim.insuranceId)?.name
                          ? ` • ${insurances.find((i) => i.id === claim.insuranceId)!.name}`
                          : ''}
                      </p>
                      <p className="text-xs text-slate-500 mt-1">
                        Created {new Date(claim.createdAt).toLocaleDateString()}
                        {claim.submittedAt && ` • Submitted ${new Date(claim.submittedAt).toLocaleDateString()}`}
                        {claim.paidAt && ` • Paid ${new Date(claim.paidAt).toLocaleDateString()}`}
                      </p>
                    </div>
                  </div>

                  {/* Right: Amount, AI Score, Actions */}
                  <div className="flex items-center gap-4">
                    {/* Amount */}
                    <div className="text-right">
                      <p className="font-semibold text-lg">${parseFloat(claim.totalAmount).toFixed(2)}</p>
                      {claim.paidAmount && (
                        <p className="text-sm text-green-600">
                          Paid: ${parseFloat(claim.paidAmount).toFixed(2)}
                        </p>
                      )}
                    </div>

                    {/* AI Score */}
                    {claim.aiReviewScore && (
                      <div className={`px-3 py-1 rounded-lg text-center ${getAiScoreColor(parseFloat(claim.aiReviewScore))}`}>
                        <p className="font-bold text-lg">{parseFloat(claim.aiReviewScore).toFixed(0)}</p>
                        <p className="text-xs">AI Score</p>
                      </div>
                    )}

                    {/* Denial Risk Badge */}
                    {claim.denialPrediction && (
                      <div
                        className={`px-3 py-1 rounded-lg text-center cursor-pointer ${getDenialRiskColor(claim.denialPrediction.riskScore).light} border`}
                        onClick={() => {
                          setSelectedClaim(claim);
                          setDenialPredictionResult(claim.denialPrediction);
                          setShowDenialPrediction(true);
                        }}
                        title="Click to view denial risk details"
                      >
                        <p className={`font-bold text-lg ${getDenialRiskColor(claim.denialPrediction.riskScore).text}`}>
                          {claim.denialPrediction.riskScore}
                        </p>
                        <p className="text-xs text-muted-foreground">Risk</p>
                      </div>
                    )}

                    {/* Hold reason badge */}
                    {claim.status === 'held' && claim.holdReason && (
                      <Badge variant="outline" className="bg-orange-50 text-orange-700 border-orange-300">
                        {claim.holdReason}
                      </Badge>
                    )}

                    {/* Actions */}
                    <div className="flex items-center gap-2">
                      {claim.status === 'held' && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="border-orange-300 text-orange-700 hover:bg-orange-50"
                          onClick={() => {
                            setAuthClaimId(claim.id);
                            setAuthNumber(claim.authorizationNumber || "");
                            setShowAuthDialog(true);
                          }}
                        >
                          <ShieldCheck className="w-4 h-4 mr-1" />
                          Enter Authorization
                        </Button>
                      )}
                      {(claim.status === 'draft' || claim.status === 'held') && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setSelectedClaim(claim);
                              predictDenialRisk(claim.id);
                            }}
                            disabled={predictingDenial}
                          >
                            {predictingDenial ? (
                              <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                            ) : (
                              <ShieldAlert className="w-4 h-4 mr-1" />
                            )}
                            Check Risk
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => dryRunMutation.mutate(claim.id)}
                            disabled={dryRunMutation.isPending}
                            title="Send this claim to the clearinghouse's TEST environment. Nothing reaches the payer and the claim is not marked submitted."
                            data-testid={`button-dry-run-${claim.id}`}
                          >
                            {dryRunMutation.isPending ? (
                              <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                            ) : (
                              <ShieldCheck className="w-4 h-4 mr-1" />
                            )}
                            Test Run
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => {
                              setSelectedClaim(claim);
                              notifyIfPatientArchived(claim.patientId);
                              setPreSubmitClaimId(claim.id);
                              predictDenialRisk(claim.id);
                            }}
                            disabled={submitClaimMutation.isPending || predictingDenial}
                          >
                            {predictingDenial && preSubmitClaimId === claim.id ? (
                              <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                            ) : (
                              <Send className="w-4 h-4 mr-1" />
                            )}
                            Submit
                          </Button>
                        </>
                      )}

                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="sm" aria-label={`Actions for claim ${claim.claimNumber}`} data-testid={`menu-trigger-claim-${claim.id}`}>
                            <MoreVertical className="w-4 h-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onClick={() => handleViewClaim(claim)}>
                            <Eye className="w-4 h-4 mr-2" />
                            View Details
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => {
                              setSelectedClaim(claim);
                              setLoadingLineItems(true);
                              fetch(`/api/claims/${claim.id}/line-items`, { credentials: "include" })
                                .then(r => r.ok ? r.json() : [])
                                .then(items => {
                                  setClaimLineItems(items);
                                  setLoadingLineItems(false);
                                  setTimeout(() => {
                                    const btn = document.getElementById("superbill-print-trigger");
                                    if (btn) btn.click();
                                  }, 100);
                                })
                                .catch(() => setLoadingLineItems(false));
                            }}
                          >
                            <Printer className="w-4 h-4 mr-2" />
                            Print Superbill
                          </DropdownMenuItem>
                          {claim.status === 'draft' && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                className="text-destructive focus:text-destructive"
                                onClick={() => { setDeleteError(null); setClaimPendingDelete(claim); }}
                                data-testid={`menu-delete-claim-${claim.id}`}
                              >
                                <Trash2 className="w-4 h-4 mr-2" />
                                Delete draft
                              </DropdownMenuItem>
                            </>
                          )}
                          {claim.status === 'submitted' && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onClick={() => checkStatusMutation.mutate(claim.id)}
                                disabled={checkStatusMutation.isPending}
                              >
                                <RefreshCw className={`w-4 h-4 mr-2 ${checkStatusMutation.isPending ? 'animate-spin' : ''}`} />
                                Check Status
                              </DropdownMenuItem>
                              {canManageClaims && (
                                <>
                                  <DropdownMenuItem onClick={() => handleMarkPaid(claim)}>
                                    <CheckCircle className="w-4 h-4 mr-2 text-green-600" />
                                    Mark as Paid
                                  </DropdownMenuItem>
                                  <DropdownMenuItem onClick={() => handleDenyClaim(claim)}>
                                    <Ban className="w-4 h-4 mr-2 text-red-600" />
                                    Deny Claim
                                  </DropdownMenuItem>
                                </>
                              )}
                            </>
                          )}
                          {claim.status === 'paid' && claim.billingOrder !== 'secondary' && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onClick={() => submitSecondaryMutation.mutate(claim.id)}
                                disabled={submitSecondaryMutation.isPending}
                              >
                                <Copy className="w-4 h-4 mr-2 text-purple-600" />
                                Submit to Secondary
                              </DropdownMenuItem>
                            </>
                          )}
                          {(claim.status === 'denied' || claim.status === 'rejected') && canManageClaims && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onClick={() => {
                                  setReopeningClaim(claim);
                                  setReopenReason('');
                                }}
                                data-testid={`menu-fix-resubmit-${claim.id}`}
                              >
                                <RefreshCw className="w-4 h-4 mr-2 text-blue-600" />
                                Fix & Resubmit
                              </DropdownMenuItem>
                            </>
                          )}
                          {['submitted', 'denied', 'rejected'].includes(claim.status || '') && canManageClaims && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onClick={() => {
                                  setVoidingClaim(claim);
                                  setVoidReason('');
                                }}
                                data-testid={`menu-void-${claim.id}`}
                              >
                                <Ban className="w-4 h-4 mr-2 text-slate-600" />
                                Void Claim
                              </DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>
                </div>

                {/* AI Review Notes */}
                {claim.aiReviewNotes && (
                  <div className="mt-3 p-3 bg-blue-50 rounded-lg border border-blue-100">
                    <p className="text-sm text-blue-800">
                      <strong>AI Review:</strong> {claim.aiReviewNotes}
                    </p>
                  </div>
                )}

                {/* Denial Reason */}
                {claim.denialReason && (
                  <div className="mt-3 p-3 bg-red-50 rounded-lg border border-red-100">
                    <p className="text-sm text-red-800">
                      <strong>Denial Reason:</strong> {claim.denialReason}
                    </p>
                  </div>
                )}

                {/* Phase 5 — STC-aware rejection hints (actionable next steps) */}
                {Array.isArray((claim as any).rejectionHints) &&
                  (claim as any).rejectionHints.length > 0 && (
                    <div
                      className="mt-2 p-3 bg-amber-50 rounded-lg border border-amber-200"
                      data-testid={`banner-rejection-hints-${claim.id}`}
                    >
                      <p className="text-xs font-semibold text-amber-800 uppercase tracking-wide mb-1.5">
                        Suggested next steps
                      </p>
                      <ul className="text-sm text-amber-900 space-y-1.5 list-disc pl-5">
                        {((claim as any).rejectionHints as string[]).map((hint, i) => (
                          <li key={i}>{hint}</li>
                        ))}
                      </ul>
                    </div>
                  )}
              </CardContent>
            </Card>
          ))
        ) : claimsError ? (
          // A failed load must NEVER render as "you have no claims". On
          // 2026-08-26 an MFA-lapsed session showed "Create your first claim"
          // over a practice full of them — the data looked deleted.
          <Card>
            <CardContent className="p-6">
              <QueryErrorState error={claimsError} what="claims" onRetry={() => refetchClaims()} />
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="p-12">
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <FileText className="h-12 w-12 text-muted-foreground mb-4" />
                {searchTerm || statusFilter !== "all" ? (
                  <>
                    <h3 className="text-lg font-semibold mb-2">No claims match your filters</h3>
                    <p className="text-muted-foreground mb-6 max-w-md">
                      Try adjusting your search term or status filter to find what you're looking for.
                    </p>
                  </>
                ) : (
                  <>
                    <h3 className="text-lg font-semibold mb-2">Create your first claim</h3>
                    <p className="text-muted-foreground mb-4 max-w-md">
                      Claims are how you bill insurance for patient sessions. Once created, you can:
                    </p>
                    <ul className="text-muted-foreground text-sm mb-6 space-y-1">
                      <li>Submit claims electronically to payers</li>
                      <li>Track payment status and denied claims</li>
                    </ul>
                    <Button onClick={() => setShowCreateDialog(true)}>
                      <Plus className="w-4 h-4 mr-2" />
                      Create Your First Claim
                    </Button>
                  </>
                )}
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Pagination controls */}
      {totalClaims > CLAIMS_PAGE_SIZE && (
        <div className="flex items-center justify-between gap-4 pt-4">
          <p className="text-sm text-muted-foreground">
            Showing {(page - 1) * CLAIMS_PAGE_SIZE + 1}
            –{Math.min(page * CLAIMS_PAGE_SIZE, totalClaims)} of {totalClaims}
          </p>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="min-h-[40px]"
              disabled={page <= 1 || claimsLoading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </Button>
            <span className="text-sm text-muted-foreground whitespace-nowrap">
              Page {page} of {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="min-h-[40px]"
              disabled={page >= totalPages || claimsLoading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      {/* Claim Detail Dialog - full-screen on mobile */}
      <Dialog open={showDetailDialog} onOpenChange={setShowDetailDialog}>
        <DialogContent className="sm:max-w-[800px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-3">
              Claim {selectedClaim?.claimNumber}
              {selectedClaim && (
                <Badge className={getStatusBadge(selectedClaim.status)}>
                  {selectedClaim.status.charAt(0).toUpperCase() + selectedClaim.status.slice(1)}
                </Badge>
              )}
              {selectedClaim?.billingOrder === 'secondary' && (
                <Badge variant="outline" className="bg-purple-50 text-purple-700 border-purple-200">Secondary</Badge>
              )}
            </DialogTitle>
            <DialogDescription>
              {selectedClaim && `${getPatientName(selectedClaim.patientId)} · ${getInsuranceName(selectedClaim.insuranceId)}`}
            </DialogDescription>
          </DialogHeader>
          {selectedClaim && (
            <ClaimFullDetail
              claim={selectedClaim}
              lineItems={claimLineItems}
              loadingLineItems={loadingLineItems}
              appeals={claimAppeals}
              loadingAppeals={loadingAppeals}
              getPatientName={getPatientName}
              getInsuranceName={getInsuranceName}
              getStatusBadge={getStatusBadge}
              submitSecondaryMutation={submitSecondaryMutation}
              regenerateAppealMutation={regenerateAppealMutation}
              onEditInsurance={(patientId) => setInsuranceFixPatientId(patientId)}
              cptCodes={cptCodes}
              onLineItemAdded={() => {
                fetchLineItems(selectedClaim.id);
                invalidateClaims();
              }}
            />

          )}
        </DialogContent>
      </Dialog>

      {/* Mark as Paid Dialog */}
      <Dialog open={showPayDialog} onOpenChange={setShowPayDialog}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>Mark Claim as Paid</DialogTitle>
            <DialogDescription>
              Enter the amount received for {selectedClaim?.claimNumber}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>Paid Amount ($)</Label>
              <Input
                type="number"
                step="0.01"
                value={paidAmount}
                onChange={(e) => setPaidAmount(e.target.value)}
                placeholder="0.00"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setShowPayDialog(false)}>
                Cancel
              </Button>
              <Button
                onClick={() => selectedClaim && markPaidMutation.mutate({ claimId: selectedClaim.id, paidAmount })}
                disabled={markPaidMutation.isPending || !paidAmount}
              >
                {markPaidMutation.isPending ? "Saving..." : "Mark as Paid"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Deny Claim Dialog */}
      <Dialog open={showDenyDialog} onOpenChange={setShowDenyDialog}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>Deny Claim</DialogTitle>
            <DialogDescription>
              Enter the reason for denying {selectedClaim?.claimNumber}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>Denial Reason</Label>
              <Input
                value={denialReason}
                onChange={(e) => setDenialReason(e.target.value)}
                placeholder="Enter reason for denial"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setShowDenyDialog(false)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                onClick={() => selectedClaim && denyClaimMutation.mutate({ claimId: selectedClaim.id, denialReason })}
                disabled={denyClaimMutation.isPending || !denialReason}
              >
                {denyClaimMutation.isPending ? "Saving..." : "Deny Claim"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Void Dialog — closes a sent claim with a required reason. */}
      <Dialog
        open={voidingClaim !== null}
        onOpenChange={(open) => {
          if (!open) {
            setVoidingClaim(null);
            setVoidReason('');
          }
        }}
      >
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>Void Claim</DialogTitle>
            <DialogDescription>
              {voidingClaim?.claimNumber
                ? `Close ${voidingClaim.claimNumber} so it is no longer worked or counted.`
                : 'Close this claim so it is no longer worked or counted.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-sm text-amber-900 dark:text-amber-100" data-testid="text-void-notice">
              Voiding changes this claim in TherapyBill only. <strong>Nothing is sent to the payer.</strong> The
              claim leaves open balances and rates, its open tasks are dismissed and any unsent appeal
              draft is withdrawn. A voided claim cannot be reopened.
              <p className="mt-2" data-testid="text-void-payer-notice">
                The payer still has this claim. It must also be cancelled with the payer separately.
              </p>
            </div>
            <div>
              <Label htmlFor="void-reason">Why is this claim being voided?</Label>
              <Input
                id="void-reason"
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder="e.g. Duplicate of a claim already paid"
                maxLength={500}
                data-testid="input-void-reason"
              />
              <p className="text-xs text-muted-foreground mt-1">
                Saved on the claim's history for your records.
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  setVoidingClaim(null);
                  setVoidReason('');
                }}
                disabled={voidClaimMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                onClick={() =>
                  voidingClaim &&
                  voidClaimMutation.mutate({ claimId: voidingClaim.id, reason: voidReason })
                }
                disabled={voidClaimMutation.isPending || voidReason.trim().length < 3}
                data-testid="button-confirm-void"
              >
                {voidClaimMutation.isPending ? "Voiding..." : "Void Claim"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Fix & Resubmit Dialog — reopens a denied/rejected claim to draft
          with a required reason. After closing, the biller edits the claim
          (adds auth number, fixes modifier, etc.) and hits Submit normally.
          Next submission goes out as an 837P replacement (freq 7). */}
      <Dialog
        open={reopeningClaim !== null}
        onOpenChange={(open) => {
          if (!open) {
            setReopeningClaim(null);
            setReopenReason('');
          }
        }}
      >
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>Fix & Resubmit Claim</DialogTitle>
            <DialogDescription>
              {reopeningClaim?.claimNumber
                ? `Move ${reopeningClaim.claimNumber} back to draft so you can fix the issue and resubmit.`
                : 'Move this claim back to draft so you can fix the issue and resubmit.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="p-3 rounded-md bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 text-sm text-blue-900 dark:text-blue-100">
              After clicking Reopen, this claim goes back to <strong>Draft</strong> status.
              Update whatever field was wrong (e.g. enter the retroactive authorization number,
              fix a modifier, correct the diagnosis), then click <strong>Submit</strong>. The
              next submission will go out as a <strong>replacement claim</strong> so the payer
              treats it as a correction, not a duplicate.
            </div>
            <div>
              <Label htmlFor="reopen-reason">What are you fixing?</Label>
              <Input
                id="reopen-reason"
                value={reopenReason}
                onChange={(e) => setReopenReason(e.target.value)}
                placeholder="e.g. Added retroactive prior authorization from Aetna"
                data-testid="input-reopen-reason"
              />
              <p className="text-xs text-muted-foreground mt-1">
                This is saved on the claim for your records — the payer never sees it.
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  setReopeningClaim(null);
                  setReopenReason('');
                }}
                disabled={reopenClaimMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                onClick={() =>
                  reopeningClaim &&
                  reopenClaimMutation.mutate({
                    claimId: reopeningClaim.id,
                    reason: reopenReason,
                  })
                }
                disabled={reopenClaimMutation.isPending || reopenReason.trim().length < 3}
                className="bg-blue-600 hover:bg-blue-700 text-white"
                data-testid="button-confirm-reopen"
              >
                {reopenClaimMutation.isPending ? "Reopening..." : "Reopen to Draft"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Denial Risk Prediction Dialog */}
      <Dialog open={showDenialPrediction} onOpenChange={(open) => {
        setShowDenialPrediction(open);
        if (!open) {
          setPreSubmitClaimId(null);
          setSubmitError(null);
        }
      }}>
        <DialogContent className="sm:max-w-[650px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="w-5 h-5" />
              {preSubmitClaimId ? 'Pre-Submission Denial Risk Check' : 'Denial Risk Analysis'}
            </DialogTitle>
            <DialogDescription>
              {selectedClaim?.claimNumber} - {preSubmitClaimId ? 'Review risk factors before submitting this claim' : 'AI-powered denial prediction'}
            </DialogDescription>
          </DialogHeader>

          {predictingDenial ? (
            <div className="flex flex-col items-center justify-center py-12">
              <Loader2 className="w-10 h-10 animate-spin text-blue-500 mb-4" />
              <p className="text-sm text-muted-foreground">Analyzing claim for denial risk...</p>
              <p className="text-xs text-slate-400 mt-1">Checking CPT/ICD codes, documentation, and payer patterns</p>
            </div>
          ) : denialPredictionResult ? (
            <div className="space-y-5">
              {/* Pre-submission warning for high risk */}
              {preSubmitClaimId && denialPredictionResult.riskLevel === 'high' && (
                <div className="bg-red-50 border border-red-300 rounded-lg p-3 flex items-start gap-2">
                  <CircleAlert className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="font-medium text-red-900 text-sm">High denial risk detected</p>
                    <p className="text-xs text-red-700 mt-0.5">
                      This claim has a high likelihood of denial. Review the issues below and consider fixing them before submitting.
                    </p>
                  </div>
                </div>
              )}
              {preSubmitClaimId && denialPredictionResult.riskLevel === 'low' && (
                <div className="bg-green-50 border border-green-300 rounded-lg p-3 flex items-start gap-2">
                  <ShieldCheck className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="font-medium text-green-900 text-sm">Claim looks good to submit</p>
                    <p className="text-xs text-green-700 mt-0.5">
                      No significant denial risks were found. You can proceed with submission.
                    </p>
                  </div>
                </div>
              )}
              {/* Risk Score Gauge */}
              <div className={`rounded-lg border p-4 ${getDenialRiskColor(denialPredictionResult.riskScore).light}`}>
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    {denialPredictionResult.riskScore < 30 ? (
                      <ShieldCheck className="w-6 h-6 text-green-600" />
                    ) : denialPredictionResult.riskScore < 70 ? (
                      <TriangleAlert className="w-6 h-6 text-yellow-600" />
                    ) : (
                      <ShieldAlert className="w-6 h-6 text-red-600" />
                    )}
                    <div>
                      <p className="font-semibold text-lg">
                        Risk Score: {denialPredictionResult.riskScore}/100
                      </p>
                      <p className="text-sm capitalize">
                        {denialPredictionResult.riskLevel} Risk
                      </p>
                    </div>
                  </div>
                  <div className={`text-3xl font-bold ${getDenialRiskColor(denialPredictionResult.riskScore).text}`}>
                    {denialPredictionResult.riskScore}
                  </div>
                </div>
                {/* Score bar */}
                <div className="w-full bg-slate-200 rounded-full h-3 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${getDenialRiskColor(denialPredictionResult.riskScore).bg}`}
                    style={{ width: `${denialPredictionResult.riskScore}%` }}
                  />
                </div>
                <div className="flex justify-between text-xs text-slate-500 mt-1">
                  <span>Low Risk</span>
                  <span>Medium</span>
                  <span>High Risk</span>
                </div>
              </div>

              {/* Overall Recommendation */}
              <div className="bg-blue-50 rounded-lg border border-blue-200 p-4">
                <div className="flex items-start gap-2">
                  <Lightbulb className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="font-medium text-blue-900 text-sm">Recommendation</p>
                    <p className="text-sm text-blue-800 mt-1">{denialPredictionResult.overallRecommendation}</p>
                  </div>
                </div>
              </div>

              {/* Issues List */}
              {denialPredictionResult.issues.length > 0 ? (
                <div>
                  <h4 className="font-semibold text-foreground mb-3 flex items-center gap-2">
                    <AlertCircle className="w-4 h-4" />
                    Identified Issues ({denialPredictionResult.issues.length})
                  </h4>
                  <div className="space-y-3">
                    {denialPredictionResult.issues
                      .sort((a, b) => {
                        const order: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
                        return (order[a.severity] ?? 3) - (order[b.severity] ?? 3);
                      })
                      .map((issue, index) => (
                        <div
                          key={index}
                          className="border rounded-lg p-3 bg-card"
                        >
                          <div className="flex items-start gap-2">
                            {getSeverityIcon(issue.severity)}
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-medium text-sm text-foreground">
                                  {issue.category}
                                </span>
                                <Badge
                                  variant="outline"
                                  className={`text-xs ${getSeverityBadgeColor(issue.severity)}`}
                                >
                                  {issue.severity}
                                </Badge>
                              </div>
                              <p className="text-sm text-slate-700 mt-1">{issue.description}</p>
                              <div className="mt-2 flex items-start gap-1.5 bg-slate-50 rounded p-2">
                                <Lightbulb className="w-3.5 h-3.5 text-amber-500 flex-shrink-0 mt-0.5" />
                                <p className="text-xs text-muted-foreground">{issue.suggestion}</p>
                              </div>
                            </div>
                          </div>
                        </div>
                      ))}
                  </div>
                </div>
              ) : (
                <div className="text-center py-6 bg-green-50 rounded-lg border border-green-200">
                  <ShieldCheck className="w-8 h-8 text-green-500 mx-auto mb-2" />
                  <p className="text-sm font-medium text-green-800">No issues detected</p>
                  <p className="text-xs text-green-600 mt-1">This claim looks good to submit</p>
                </div>
              )}

              {preSubmitClaimId && submitError && (
                <Alert variant="destructive" data-testid="alert-submit-error">
                  <AlertCircle className="h-4 w-4" />
                  <AlertTitle>Claim was not submitted</AlertTitle>
                  <AlertDescription>{submitError}</AlertDescription>
                </Alert>
              )}

              {/* Action buttons */}
              <div className="flex justify-between items-center pt-2 border-t">
                <p className="text-xs text-slate-400">
                  Analyzed: {new Date(denialPredictionResult.analyzedAt).toLocaleString()}
                </p>
                <div className="flex gap-2">
                  {selectedClaim && !preSubmitClaimId && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => predictDenialRisk(selectedClaim.id)}
                      disabled={predictingDenial}
                    >
                      <RefreshCw className={`w-4 h-4 mr-1 ${predictingDenial ? 'animate-spin' : ''}`} />
                      Re-check
                    </Button>
                  )}
                  {preSubmitClaimId ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setPreSubmitClaimId(null);
                          setSubmitError(null);
                          setShowDenialPrediction(false);
                        }}
                      >
                        Go Back to Fix
                      </Button>
                      <Button
                        size="sm"
                        variant={denialPredictionResult.riskLevel === 'high' ? 'destructive' : 'default'}
                        onClick={() => {
                          // Stay open until the server answers: a refusal is
                          // shown right here (submitError), success closes it.
                          setSubmitError(null);
                          submitClaimMutation.mutate(preSubmitClaimId);
                        }}
                        disabled={submitClaimMutation.isPending}
                      >
                        {submitClaimMutation.isPending ? (
                          <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                        ) : (
                          <Send className="w-4 h-4 mr-1" />
                        )}
                        {denialPredictionResult.riskLevel === 'high' ? 'Submit Anyway' : 'Submit Claim'}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      onClick={() => setShowDenialPrediction(false)}
                    >
                      Close
                    </Button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="text-center py-8">
              <ShieldAlert className="w-8 h-8 text-slate-400 mx-auto mb-2" />
              <p className="text-sm text-slate-500">No prediction data available</p>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Authorization Dialog */}
      <Dialog open={showAuthDialog} onOpenChange={(open) => { if (!open) { setShowAuthDialog(false); setAuthNumber(""); setAuthClaimId(null); } }}>
        <DialogContent className="sm:max-w-[425px]">
          <DialogHeader>
            <DialogTitle>Enter Authorization Number</DialogTitle>
            <DialogDescription>
              This payer requires prior authorization. Enter the authorization number to release the hold and allow submission.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div>
              <Label htmlFor="auth-number">Authorization Number</Label>
              <Input
                id="auth-number"
                value={authNumber}
                onChange={(e) => setAuthNumber(e.target.value)}
                placeholder="e.g., AUTH-2024-12345"
                className="mt-1"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => { setShowAuthDialog(false); setAuthNumber(""); setAuthClaimId(null); }}>
                Cancel
              </Button>
              <Button
                onClick={() => {
                  if (authClaimId && authNumber.trim()) {
                    enterAuthorizationMutation.mutate({ claimId: authClaimId, authorizationNumber: authNumber.trim() });
                  }
                }}
                disabled={!authNumber.trim() || enterAuthorizationMutation.isPending}
              >
                {enterAuthorizationMutation.isPending ? (
                  <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                ) : (
                  <ShieldCheck className="w-4 h-4 mr-1" />
                )}
                Save Authorization
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Scrub Results Dialog */}
      <Dialog open={showScrubResults} onOpenChange={setShowScrubResults}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {scrubErrors.length > 0 ? (
                <><XCircle className="w-5 h-5 text-red-500" /> Pre-Submission Scrub Failed</>
              ) : (
                <><AlertCircle className="w-5 h-5 text-yellow-500" /> Submission Warnings</>
              )}
            </DialogTitle>
            <DialogDescription>
              {scrubErrors.length > 0
                ? "The following issues must be resolved before this claim can be submitted."
                : "The claim was submitted, but these warnings should be reviewed."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2 max-h-[400px] overflow-y-auto">
            {scrubErrors.length > 0 && (
              <div className="space-y-2">
                <Label className="text-red-700 font-semibold text-xs uppercase tracking-wide">Errors</Label>
                {scrubErrors.map((err, i) => (
                  <div key={i} className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-md p-2.5">
                    <XCircle className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" />
                    <p className="text-sm text-red-800">{err}</p>
                  </div>
                ))}
              </div>
            )}
            {scrubWarnings.length > 0 && (
              <div className="space-y-2">
                <Label className="text-yellow-700 font-semibold text-xs uppercase tracking-wide">Warnings</Label>
                {scrubWarnings.map((warn, i) => (
                  <div key={i} className="flex items-start gap-2 bg-yellow-50 border border-yellow-200 rounded-md p-2.5">
                    <AlertCircle className="w-4 h-4 text-yellow-500 flex-shrink-0 mt-0.5" />
                    <p className="text-sm text-yellow-800">{warn}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2">
            {(() => {
              // Show "Fix insurance" shortcut when at least one error mentions
              // insurance/member/policy/effective and we can identify the patient.
              // Saves the user from hunting for the patient in the Patients tab.
              const insurancePat = /insurance|member id|policy|effective|termination/i;
              const hasInsuranceError = scrubErrors.some((e) => insurancePat.test(e));
              const claim = preSubmitClaimId
                ? (claims as any[] | undefined)?.find((c) => c.id === preSubmitClaimId)
                : null;
              const patientId = claim?.patientId ?? null;
              if (!hasInsuranceError || !patientId) return null;
              return (
                <Button
                  variant="outline"
                  onClick={() => {
                    setInsuranceFixPatientId(patientId);
                    setShowScrubResults(false);
                  }}
                  data-testid="button-fix-insurance"
                >
                  Fix insurance
                </Button>
              );
            })()}
            <Button onClick={() => setShowScrubResults(false)}>Close</Button>
          </div>
        </DialogContent>
      </Dialog>

      {(() => {
        if (!insuranceFixPatientId) return null;
        const patient = (patients as any[] | undefined)?.find((p) => p.id === insuranceFixPatientId);
        if (!patient) return null;
        return (
          <InsuranceEditDialog
            open={!!insuranceFixPatientId}
            onOpenChange={(open) => { if (!open) setInsuranceFixPatientId(null); }}
            patientId={patient.id}
            patientName={`${patient.firstName} ${patient.lastName}`}
            initialValues={patient}
            onSaved={() => {
              // After save, prompt the user to retry by reopening the submit
              // confirmation modal. We deliberately don't auto-submit — the user
              // may have other fields to review.
              toast({
                title: 'Insurance updated',
                description: 'Click Submit on the claim to retry.',
              });
            }}
          />
        );
      })()}

      <AddPayerDialog
        open={addPayerFor != null}
        onOpenChange={(open) => { if (!open) setAddPayerFor(null); }}
        initialQuery={addPayerFor ?? ''}
        onAdded={(insurance) => {
          // Select the payer we just added so the user does not have to find
          // it again in the dropdown they were already blocked on.
          form.setValue('insuranceId', String(insurance.id), { shouldDirty: true });
          setAddPayerFor(null);
        }}
      />

      {/* Hidden Superbill Print Trigger */}
      <div style={{ display: "none" }}>
        <PrintLayout
          trigger={
            <button id="superbill-print-trigger" type="button">Print Superbill</button>
          }
          title="Superbill"
          practiceName="TherapyBill Practice"
        >
          {selectedClaim && (
            <SuperbillPrintView
              claimNumber={selectedClaim.claimNumber}
              serviceDate={selectedClaim.createdAt}
              providerName="Rendering Provider"
              patientName={getPatientName(selectedClaim.patientId)}
              insuranceName={getInsuranceName(selectedClaim.insuranceId)}
              diagnosisCodes={
                claimLineItems
                  .filter((li: any) => li.icd10Code)
                  .map((li: any) => ({
                    code: li.icd10Code || "",
                    description: li.icd10Description || li.icd10Code || "",
                  }))
              }
              lineItems={
                claimLineItems.map((li: any) => ({
                  cptCode: li.cptCode || "",
                  modifier: li.modifier || null,
                  description: li.description || li.cptCode || "",
                  units: li.units || 1,
                  chargeAmount: li.chargeAmount || li.unitCharge || "0",
                  icd10Pointer: li.icd10Pointer || "A",
                }))
              }
              totalAmount={selectedClaim.totalAmount}
            />
          )}
        </PrintLayout>

        {/* Delete-draft confirmation. Rendered outside the row menu so the
            menu finishes closing before any modal appears. */}
        <AlertDialog open={!!claimPendingDelete} onOpenChange={(open) => { if (!open) { setClaimPendingDelete(null); setDeleteError(null); } }}>
          <AlertDialogContent data-testid="dialog-delete-claim">
            <AlertDialogHeader>
              <AlertDialogTitle>Delete draft claim {claimPendingDelete?.claimNumber}?</AlertDialogTitle>
              <AlertDialogDescription>
                It has never been sent anywhere, so nothing is withdrawn — but this cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {deleteError && (
              <Alert variant="destructive" data-testid="alert-delete-error">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle>Couldn't delete this claim</AlertTitle>
                <AlertDescription>{deleteError}</AlertDescription>
              </Alert>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel data-testid="button-cancel-delete-claim">Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                disabled={deleteClaimMutation.isPending}
                onClick={(e) => {
                  // Keep the dialog open until the request settles.
                  e.preventDefault();
                  if (claimPendingDelete) deleteClaimMutation.mutate(claimPendingDelete.id);
                }}
                data-testid="button-confirm-delete-claim"
              >
                {deleteClaimMutation.isPending ? "Deleting…" : "Delete draft"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  );
}
