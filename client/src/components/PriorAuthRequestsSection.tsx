import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { apiRequest } from '@/lib/queryClient';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Download,
  ExternalLink,
  Info,
  Loader2,
  Plus,
  Settings2,
  Sparkles,
  XCircle,
} from 'lucide-react';
import PayerAuthRequirementsDialog from '@/components/PayerAuthRequirementsDialog';
import {
  EVENT_LABELS,
  STATUS_LABELS,
  SUBMISSION_METHODS,
  errorMessage,
  followUpLabel,
  formatDay,
  type CheckFinding,
  type CheckResult,
  type PriorAuthEvent,
  type PriorAuthRequestView,
  type PriorAuthStatus,
} from '@/lib/priorAuth';

/**
 * Prior authorization requests for one patient.
 *
 * The practice prepares a request here: the pre-send check says what is
 * missing, the request form and letter download as one PDF, and a person
 * sends it to the payer. After that the request sits in the follow-up queue
 * until the decision is recorded. An approval becomes a tracked
 * authorization in the section above.
 *
 * Backend: /api/prior-auth-requests (see server/routes/prior-auth-requests.ts).
 */

const BASE = '/api/prior-auth-requests';
const SELECT_CLASS =
  'flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

interface Props {
  patientId: number;
  /** The patient's insurance company, used to start a payer requirement. */
  payerName?: string | null;
}

export default function PriorAuthRequestsSection({ patientId, payerName }: Props) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [newOpen, setNewOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [form, setForm] = useState({
    cptCode: '',
    diagnosisCode: '',
    requestedUnits: '',
    requestedStartDate: '',
    requestedEndDate: '',
    frequency: '',
  });

  const { data: listData, isLoading } = useQuery<PriorAuthRequestView[]>({
    queryKey: [BASE, 'list', patientId],
    queryFn: async () => (await apiRequest('GET', `${BASE}?patientId=${patientId}`)).json(),
  });
  // Anything that is not a list (an error body, for one) is shown as no requests.
  const requests = Array.isArray(listData) ? listData : [];

  const createMutation = useMutation({
    mutationFn: async () => (await apiRequest('POST', BASE, { patientId, ...form })).json(),
    onSuccess: (created: PriorAuthRequestView) => {
      queryClient.invalidateQueries({ queryKey: [BASE] });
      setNewOpen(false);
      setForm({ cptCode: '', diagnosisCode: '', requestedUnits: '', requestedStartDate: '', requestedEndDate: '', frequency: '' });
      setOpenId(created.id);
    },
    onError: (err) => toast({ title: "Couldn't create the request", description: errorMessage(err), variant: 'destructive' }),
  });

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h4 className="font-medium text-slate-900 flex items-center gap-2">
          <ClipboardList className="w-4 h-4" aria-hidden="true" />
          Authorization requests
        </h4>
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" onClick={() => setRulesOpen(true)}>
            <Settings2 className="w-4 h-4 mr-1" />
            Payer requirements
          </Button>
          <Button variant="outline" size="sm" onClick={() => setNewOpen(true)}>
            <Plus className="w-4 h-4 mr-1" />
            New request
          </Button>
        </div>
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : requests.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No authorization requests for this patient. Start one to check it against the payer’s
          requirements and download a filled request form.
        </p>
      ) : (
        <ul className="divide-y rounded-md border">
          {requests.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                className="w-full text-left p-3 hover:bg-muted/50 flex items-center gap-3"
                onClick={() => setOpenId(r.id)}
                data-testid={`prior-auth-request-${r.id}`}
              >
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium">
                    <span className="font-mono">{r.cptCode}</span> · {r.requestedUnits} unit{r.requestedUnits === 1 ? '' : 's'}
                    {r.payerName ? ` · ${r.payerName}` : ''}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatDay(r.requestedStartDate)} to {formatDay(r.requestedEndDate)}
                    {(r.status === 'submitted' || r.status === 'pending_info') && ` · ${followUpLabel(r.daysOverdue)}`}
                  </p>
                </div>
                <StatusBadge status={r.status} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* New request */}
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New authorization request</DialogTitle>
            <DialogDescription>
              Enter what you are asking the payer to authorize. You can check it and add the letter next.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              createMutation.mutate();
            }}
          >
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="par-cpt">CPT code</Label>
                <Input id="par-cpt" required value={form.cptCode} onChange={(e) => setForm({ ...form, cptCode: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="par-icd">Diagnosis code</Label>
                <Input id="par-icd" required value={form.diagnosisCode} onChange={(e) => setForm({ ...form, diagnosisCode: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="par-units">Visits or units</Label>
                <Input id="par-units" type="number" min={1} required value={form.requestedUnits} onChange={(e) => setForm({ ...form, requestedUnits: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="par-frequency">Frequency</Label>
                <Input id="par-frequency" placeholder="2 visits a week" value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="par-start">Start date</Label>
                <Input id="par-start" type="date" value={form.requestedStartDate} onChange={(e) => setForm({ ...form, requestedStartDate: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="par-end">End date</Label>
                <Input id="par-end" type="date" value={form.requestedEndDate} onChange={(e) => setForm({ ...form, requestedEndDate: e.target.value })} />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setNewOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={createMutation.isPending}>
                {createMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Create draft
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {openId !== null && (
        <RequestDialog requestId={openId} onClose={() => setOpenId(null)} onOpenRules={() => setRulesOpen(true)} />
      )}

      <PayerAuthRequirementsDialog open={rulesOpen} onOpenChange={setRulesOpen} defaultPayerName={payerName} />
    </div>
  );
}

export function StatusBadge({ status }: { status: PriorAuthStatus }) {
  const tone: Record<PriorAuthStatus, string> = {
    draft: 'bg-slate-100 text-slate-700 border-slate-200',
    submitted: 'bg-blue-50 text-blue-700 border-blue-200',
    pending_info: 'bg-amber-50 text-amber-800 border-amber-200',
    approved: 'bg-green-50 text-green-700 border-green-200',
    denied: 'bg-red-50 text-red-700 border-red-200',
    withdrawn: 'bg-slate-100 text-slate-500 border-slate-200',
  };
  return (
    <Badge variant="outline" className={`text-xs whitespace-nowrap ${tone[status]}`}>
      {STATUS_LABELS[status]}
    </Badge>
  );
}

function FindingRow({ finding }: { finding: CheckFinding }) {
  const Icon = finding.severity === 'blocker' ? XCircle : finding.severity === 'warning' ? AlertTriangle : Info;
  const color =
    finding.severity === 'blocker' ? 'text-red-600' : finding.severity === 'warning' ? 'text-amber-600' : 'text-slate-500';
  return (
    <li className="flex items-start gap-2 text-sm">
      <Icon className={`w-4 h-4 mt-0.5 flex-shrink-0 ${color}`} aria-hidden="true" />
      <span>
        <span className="sr-only">
          {finding.severity === 'blocker' ? 'Must fix: ' : finding.severity === 'warning' ? 'Check: ' : 'Note: '}
        </span>
        {finding.message}
      </span>
    </li>
  );
}

/** One request: check, documents, letter, form download, and the steps after sending. */
export function RequestDialog({
  requestId,
  onClose,
  onOpenRules,
}: {
  requestId: number;
  onClose: () => void;
  onOpenRules?: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data, isLoading } = useQuery<{ request: PriorAuthRequestView; events: PriorAuthEvent[] }>({
    queryKey: [BASE, 'detail', requestId],
    queryFn: async () => (await apiRequest('GET', `${BASE}/${requestId}`)).json(),
  });
  const request = data?.request;
  const isDraft = request?.status === 'draft';
  const isOpen = request?.status === 'submitted' || request?.status === 'pending_info';

  const { data: check } = useQuery<CheckResult>({
    queryKey: [BASE, 'check', requestId],
    queryFn: async () => (await apiRequest('GET', `${BASE}/${requestId}/check`)).json(),
    enabled: isDraft,
  });

  const [letter, setLetter] = useState('');
  const [extraDocument, setExtraDocument] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [submitForm, setSubmitForm] = useState({ submissionMethod: '', payerReferenceNumber: '', note: '' });
  const [followUp, setFollowUp] = useState({ note: '', outcome: 'still_pending', nextFollowUpDate: '' });
  const [decision, setDecision] = useState({
    decision: 'approved',
    authorizationNumber: '',
    authorizedUnits: '',
    startDate: '',
    endDate: '',
    deniedReason: '',
  });

  // Load the saved letter and the request's own values into the forms once it arrives.
  useEffect(() => {
    if (!request) return;
    setLetter(request.letter ?? '');
    setDecision((d) => ({
      ...d,
      authorizedUnits: String(request.requestedUnits),
      startDate: request.requestedStartDate ?? '',
      endDate: request.requestedEndDate ?? '',
    }));
  }, [request?.id, request?.letter]);

  useEffect(() => {
    if (check?.rule?.submissionMethod) {
      setSubmitForm((s) => (s.submissionMethod ? s : { ...s, submissionMethod: check.rule!.submissionMethod! }));
    }
  }, [check?.rule?.submissionMethod]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: [BASE] });
  const fail = (title: string) => (err: unknown) =>
    toast({ title, description: errorMessage(err), variant: 'destructive' });

  const patchMutation = useMutation({
    mutationFn: async (body: Record<string, unknown>) => (await apiRequest('PATCH', `${BASE}/${requestId}`, body)).json(),
    onSuccess: refresh,
    onError: fail("Couldn't save"),
  });

  const draftLetterMutation = useMutation({
    mutationFn: async () => {
      if (!request) throw new Error('Request not loaded');
      const res = await apiRequest('POST', '/api/treatment-authorizations/draft-request', {
        patientId: request.patientId,
        cptCode: request.cptCode,
        diagnosisCode: request.diagnosisCode,
        requestedUnits: request.requestedUnits,
        requestedStartDate: request.requestedStartDate,
        requestedEndDate: request.requestedEndDate,
        frequency: request.frequency,
      });
      return res.json();
    },
    onSuccess: (result: { letter?: string }) => {
      setLetter(result.letter ?? '');
      toast({ title: 'Letter drafted', description: 'Read it through and edit it before saving.' });
    },
    onError: fail("Couldn't draft the letter"),
  });

  const submitMutation = useMutation({
    mutationFn: async () => (await apiRequest('POST', `${BASE}/${requestId}/submit`, submitForm)).json(),
    onSuccess: () => {
      refresh();
      toast({ title: 'Marked as sent', description: 'It is now in the follow-up queue.' });
    },
    onError: fail("Couldn't mark as sent"),
  });

  const followUpMutation = useMutation({
    mutationFn: async () =>
      (await apiRequest('POST', `${BASE}/${requestId}/follow-up`, {
        note: followUp.note,
        outcome: followUp.outcome,
        nextFollowUpDate: followUp.nextFollowUpDate || null,
      })).json(),
    onSuccess: () => {
      refresh();
      setFollowUp({ note: '', outcome: 'still_pending', nextFollowUpDate: '' });
      toast({ title: 'Follow-up recorded' });
    },
    onError: fail("Couldn't record the follow-up"),
  });

  const decisionMutation = useMutation({
    mutationFn: async () => (await apiRequest('POST', `${BASE}/${requestId}/decision`, decision)).json(),
    onSuccess: () => {
      refresh();
      // An approval adds a tracked authorization to the section above.
      queryClient.invalidateQueries({ queryKey: ['/api/treatment-authorizations'] });
      toast({ title: 'Decision recorded' });
    },
    onError: fail("Couldn't record the decision"),
  });

  const discardMutation = useMutation({
    mutationFn: async () => (await apiRequest('POST', `${BASE}/${requestId}/decision`, { decision: 'withdrawn' })).json(),
    onSuccess: () => {
      refresh();
      onClose();
    },
    onError: fail("Couldn't discard the draft"),
  });

  const downloadForm = async () => {
    setDownloading(true);
    try {
      const res = await apiRequest('GET', `${BASE}/${requestId}/form.pdf`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = `prior-auth-request-${requestId}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      fail("Couldn't build the request form")(err);
    } finally {
      setDownloading(false);
    }
  };

  const attached = request?.attachedDocuments ?? [];
  const required = check?.rule?.requiredDocuments ?? [];
  const sameDoc = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const documentNames = [...required, ...attached.filter((a) => !required.some((r) => sameDoc(r, a)))];
  const toggleDocument = (name: string, ready: boolean) => {
    const next = ready ? [...attached.filter((a) => !sameDoc(a, name)), name] : attached.filter((a) => !sameDoc(a, name));
    patchMutation.mutate({ attachedDocuments: next });
  };

  const blockers = check?.findings.filter((f) => f.severity === 'blocker') ?? [];
  const letterChanged = (request?.letter ?? '') !== letter;

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Authorization request</DialogTitle>
          <DialogDescription>
            {request
              ? `${request.patientName} · ${request.cptCode} · ${request.requestedUnits} unit${request.requestedUnits === 1 ? '' : 's'}${request.payerName ? ` · ${request.payerName}` : ''}`
              : 'Loading…'}
          </DialogDescription>
        </DialogHeader>

        {isLoading || !request ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <div className="space-y-5">
            <div className="flex items-center gap-2 flex-wrap text-sm">
              <StatusBadge status={request.status} />
              <span className="text-muted-foreground">
                {formatDay(request.requestedStartDate)} to {formatDay(request.requestedEndDate)}
                {request.frequency ? ` · ${request.frequency}` : ''}
              </span>
            </div>

            {/* Pre-send check */}
            {isDraft && (
              <section aria-labelledby="par-check-heading" className="space-y-2">
                <h3 id="par-check-heading" className="text-sm font-semibold">Pre-send check</h3>
                {!check ? (
                  <p className="text-sm text-muted-foreground">Checking…</p>
                ) : (
                  <>
                    <p className={`text-sm flex items-center gap-2 ${check.ready ? 'text-green-700' : 'text-red-700'}`}>
                      {check.ready ? <CheckCircle2 className="w-4 h-4" aria-hidden="true" /> : <XCircle className="w-4 h-4" aria-hidden="true" />}
                      {check.ready
                        ? 'Nothing is blocking this request.'
                        : `${blockers.length} item${blockers.length === 1 ? '' : 's'} to fix before sending.`}
                    </p>
                    {check.findings.length > 0 && (
                      <ul className="space-y-1.5">
                        {check.findings.map((f, i) => (
                          <FindingRow key={`${f.code}-${i}`} finding={f} />
                        ))}
                      </ul>
                    )}
                    {onOpenRules && (
                      <Button variant="link" size="sm" className="h-auto p-0" onClick={onOpenRules}>
                        {check.rule ? 'Edit payer requirements' : 'Record this payer’s requirements'}
                      </Button>
                    )}
                  </>
                )}
              </section>
            )}

            {/* Documents */}
            {!['approved', 'denied', 'withdrawn'].includes(request.status) && (
              <section aria-labelledby="par-docs-heading" className="space-y-2">
                <h3 id="par-docs-heading" className="text-sm font-semibold">Supporting documents</h3>
                <p className="text-xs text-muted-foreground">
                  Tick each document you have ready to send. They are listed on the request form.
                </p>
                {documentNames.length === 0 && (
                  <p className="text-sm text-muted-foreground">None listed yet.</p>
                )}
                {documentNames.map((name) => {
                  const ready = attached.some((a) => sameDoc(a, name));
                  const id = `par-doc-${name.replace(/[^a-z0-9]+/gi, '-')}`;
                  return (
                    <div key={name} className="flex items-center gap-2">
                      <Checkbox id={id} checked={ready} disabled={patchMutation.isPending} onCheckedChange={(v) => toggleDocument(name, v === true)} />
                      <Label htmlFor={id} className="font-normal">{name}</Label>
                    </div>
                  );
                })}
                <form
                  className="flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const name = extraDocument.trim();
                    if (!name) return;
                    toggleDocument(name, true);
                    setExtraDocument('');
                  }}
                >
                  <Input aria-label="Another document" placeholder="Add another document" value={extraDocument} onChange={(e) => setExtraDocument(e.target.value)} />
                  <Button type="submit" variant="outline" disabled={!extraDocument.trim() || patchMutation.isPending}>Add</Button>
                </form>
              </section>
            )}

            {/* Letter */}
            {!['approved', 'denied', 'withdrawn'].includes(request.status) && (
              <section aria-labelledby="par-letter-heading" className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 id="par-letter-heading" className="text-sm font-semibold">Letter of medical necessity</h3>
                  <Button variant="outline" size="sm" disabled={draftLetterMutation.isPending} onClick={() => draftLetterMutation.mutate()}>
                    {draftLetterMutation.isPending ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Sparkles className="w-4 h-4 mr-1" />}
                    Draft with AI
                  </Button>
                </div>
                <Textarea aria-labelledby="par-letter-heading" rows={8} value={letter} onChange={(e) => setLetter(e.target.value)} />
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">
                    An AI draft is a starting point. The treating provider must review and approve the letter before it is sent.
                  </p>
                  <Button size="sm" disabled={!letterChanged || patchMutation.isPending} onClick={() => patchMutation.mutate({ letter })}>
                    Save letter
                  </Button>
                </div>
              </section>
            )}

            {/* Request form */}
            <section aria-labelledby="par-form-heading" className="space-y-2">
              <h3 id="par-form-heading" className="text-sm font-semibold">Request form</h3>
              <p className="text-xs text-muted-foreground">
                A filled request form with the saved letter attached. Upload it to the payer, or copy from it into the payer’s own form.
              </p>
              <div className="flex gap-2 flex-wrap">
                <Button variant="outline" size="sm" disabled={downloading || letterChanged} onClick={downloadForm}>
                  {downloading ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Download className="w-4 h-4 mr-1" />}
                  Download request form
                </Button>
                {check?.rule?.portalUrl && (
                  <Button variant="outline" size="sm" asChild>
                    <a href={check.rule.portalUrl} target="_blank" rel="noopener noreferrer">
                      <ExternalLink className="w-4 h-4 mr-1" />
                      Open payer portal
                    </a>
                  </Button>
                )}
              </div>
              {letterChanged && <p className="text-xs text-amber-700">Save the letter first so the download includes your changes.</p>}
              {check?.rule?.phone && <p className="text-xs text-muted-foreground">Payer phone: {check.rule.phone}</p>}
            </section>

            {/* Mark as sent */}
            {isDraft && (
              <section aria-labelledby="par-send-heading" className="space-y-2 rounded-md border p-3">
                <h3 id="par-send-heading" className="text-sm font-semibold">After you send it</h3>
                <p className="text-xs text-muted-foreground">
                  TherapyBill AI does not send the request. Send it yourself, then record it here so it joins the follow-up queue.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <Label htmlFor="par-method">How you sent it</Label>
                    <select id="par-method" className={SELECT_CLASS} value={submitForm.submissionMethod} onChange={(e) => setSubmitForm({ ...submitForm, submissionMethod: e.target.value })}>
                      <option value="">Choose…</option>
                      {SUBMISSION_METHODS.map((m) => (
                        <option key={m.value} value={m.value}>{m.label}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label htmlFor="par-reference">Payer reference number</Label>
                    <Input id="par-reference" value={submitForm.payerReferenceNumber} onChange={(e) => setSubmitForm({ ...submitForm, payerReferenceNumber: e.target.value })} />
                  </div>
                </div>
                <Button disabled={!check?.ready || !submitForm.submissionMethod || submitMutation.isPending || letterChanged} onClick={() => submitMutation.mutate()}>
                  {submitMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  Mark as sent
                </Button>
                {check && !check.ready && <p className="text-xs text-red-700">Fix the items above first.</p>}
                <div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={discardMutation.isPending}
                    onClick={() => {
                      if (window.confirm('Discard this draft? It will be kept in the list as withdrawn.')) {
                        discardMutation.mutate();
                      }
                    }}
                  >
                    Discard draft
                  </Button>
                </div>
              </section>
            )}

            {/* Follow-up and decision */}
            {isOpen && (
              <>
                <section aria-labelledby="par-followup-heading" className="space-y-2 rounded-md border p-3">
                  <h3 id="par-followup-heading" className="text-sm font-semibold">Record a follow-up</h3>
                  <p className="text-xs text-muted-foreground">
                    Sent {formatDay(request.submittedDate)}
                    {request.payerReferenceNumber ? ` · reference ${request.payerReferenceNumber}` : ''}
                    {' · '}
                    {followUpLabel(request.daysOverdue)}
                  </p>
                  <div>
                    <Label htmlFor="par-fu-note">Who you reached and what they said</Label>
                    <Textarea id="par-fu-note" rows={2} value={followUp.note} onChange={(e) => setFollowUp({ ...followUp, note: e.target.value })} />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <Label htmlFor="par-fu-outcome">Result</Label>
                      <select id="par-fu-outcome" className={SELECT_CLASS} value={followUp.outcome} onChange={(e) => setFollowUp({ ...followUp, outcome: e.target.value })}>
                        <option value="still_pending">Still waiting on the payer</option>
                        <option value="info_requested">Payer asked for more information</option>
                      </select>
                    </div>
                    <div>
                      <Label htmlFor="par-fu-next">Next follow-up (blank for the usual interval)</Label>
                      <Input id="par-fu-next" type="date" value={followUp.nextFollowUpDate} onChange={(e) => setFollowUp({ ...followUp, nextFollowUpDate: e.target.value })} />
                    </div>
                  </div>
                  <Button variant="outline" disabled={!followUp.note.trim() || followUpMutation.isPending} onClick={() => followUpMutation.mutate()}>
                    {followUpMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                    Save follow-up
                  </Button>
                </section>

                <section aria-labelledby="par-decision-heading" className="space-y-2 rounded-md border p-3">
                  <h3 id="par-decision-heading" className="text-sm font-semibold">Record the decision</h3>
                  <div>
                    <Label htmlFor="par-decision">Decision</Label>
                    <select id="par-decision" className={SELECT_CLASS} value={decision.decision} onChange={(e) => setDecision({ ...decision, decision: e.target.value })}>
                      <option value="approved">Approved</option>
                      <option value="denied">Denied</option>
                      <option value="withdrawn">Withdrawn by the practice</option>
                    </select>
                  </div>
                  {decision.decision === 'approved' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <Label htmlFor="par-auth-number">Authorization number</Label>
                        <Input id="par-auth-number" value={decision.authorizationNumber} onChange={(e) => setDecision({ ...decision, authorizationNumber: e.target.value })} />
                      </div>
                      <div>
                        <Label htmlFor="par-auth-units">Units approved</Label>
                        <Input id="par-auth-units" type="number" min={1} value={decision.authorizedUnits} onChange={(e) => setDecision({ ...decision, authorizedUnits: e.target.value })} />
                      </div>
                      <div>
                        <Label htmlFor="par-auth-start">Approved from</Label>
                        <Input id="par-auth-start" type="date" value={decision.startDate} onChange={(e) => setDecision({ ...decision, startDate: e.target.value })} />
                      </div>
                      <div>
                        <Label htmlFor="par-auth-end">Approved to</Label>
                        <Input id="par-auth-end" type="date" value={decision.endDate} onChange={(e) => setDecision({ ...decision, endDate: e.target.value })} />
                      </div>
                    </div>
                  )}
                  {decision.decision === 'denied' && (
                    <div>
                      <Label htmlFor="par-denied-reason">Reason the payer gave</Label>
                      <Textarea id="par-denied-reason" rows={2} value={decision.deniedReason} onChange={(e) => setDecision({ ...decision, deniedReason: e.target.value })} />
                    </div>
                  )}
                  <Button
                    disabled={
                      decisionMutation.isPending ||
                      (decision.decision === 'approved' && !decision.authorizationNumber.trim()) ||
                      (decision.decision === 'denied' && !decision.deniedReason.trim())
                    }
                    onClick={() => decisionMutation.mutate()}
                  >
                    {decisionMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                    Save decision
                  </Button>
                </section>
              </>
            )}

            {request.status === 'approved' && (
              <p className="text-sm text-green-700">
                Approved {formatDay(request.decisionDate)}. The authorization is now tracked under Prior Authorizations for this patient.
              </p>
            )}
            {request.status === 'denied' && (
              <p className="text-sm text-red-700">
                Denied {formatDay(request.decisionDate)}{request.deniedReason ? `: ${request.deniedReason}` : '.'}
              </p>
            )}

            {/* History */}
            <section aria-labelledby="par-history-heading" className="space-y-2">
              <h3 id="par-history-heading" className="text-sm font-semibold">History</h3>
              <ul className="space-y-1.5">
                {(data?.events ?? []).map((event) => (
                  <li key={event.id} className="text-sm">
                    <span className="font-medium">{EVENT_LABELS[event.eventType] ?? event.eventType}</span>
                    <span className="text-muted-foreground">
                      {event.createdAt ? ` · ${new Date(event.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}
                    </span>
                    {event.note && <p className="text-muted-foreground whitespace-pre-wrap">{event.note}</p>}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
