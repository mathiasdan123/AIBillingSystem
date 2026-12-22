import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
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
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { errorMessage, formatDay, SUBMISSION_METHODS, type PayerRequirement } from '@/lib/priorAuth';

/**
 * Payer requirements: what each payer asks for before it will authorize a
 * service, as the practice confirmed it. The pre-send check reads these.
 * TherapyBill supplies none of its own; an empty list means nothing has been
 * recorded yet, not that no payer needs an authorization.
 */

const SELECT_CLASS =
  'flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const AUTH_REQUIRED_LABELS: Record<PayerRequirement['authRequired'], string> = {
  yes: 'Authorization needed',
  no: 'No authorization needed',
  after_visits: 'Needed after a number of visits',
  unknown: 'Not confirmed yet',
};

interface FormState {
  payerName: string;
  cptCode: string;
  authRequired: PayerRequirement['authRequired'];
  visitThreshold: string;
  requiredDocuments: string;
  submissionMethod: string;
  portalUrl: string;
  phone: string;
  reviewOrganization: string;
  typicalTurnaroundDays: string;
  followUpIntervalDays: string;
  notes: string;
  lastVerifiedDate: string;
}

function emptyForm(payerName: string): FormState {
  return {
    payerName,
    cptCode: '',
    authRequired: 'unknown',
    visitThreshold: '',
    requiredDocuments: '',
    submissionMethod: '',
    portalUrl: '',
    phone: '',
    reviewOrganization: '',
    typicalTurnaroundDays: '',
    followUpIntervalDays: '',
    notes: '',
    lastVerifiedDate: '',
  };
}

function formFrom(rule: PayerRequirement): FormState {
  return {
    payerName: rule.payerName,
    cptCode: rule.cptCode ?? '',
    authRequired: rule.authRequired,
    visitThreshold: rule.visitThreshold?.toString() ?? '',
    requiredDocuments: (rule.requiredDocuments ?? []).join('\n'),
    submissionMethod: rule.submissionMethod ?? '',
    portalUrl: rule.portalUrl ?? '',
    phone: rule.phone ?? '',
    reviewOrganization: rule.reviewOrganization ?? '',
    typicalTurnaroundDays: rule.typicalTurnaroundDays?.toString() ?? '',
    followUpIntervalDays: rule.followUpIntervalDays?.toString() ?? '',
    notes: rule.notes ?? '',
    lastVerifiedDate: rule.lastVerifiedDate ?? '',
  };
}

function toBody(form: FormState) {
  return {
    payerName: form.payerName,
    cptCode: form.cptCode || null,
    authRequired: form.authRequired,
    visitThreshold: form.authRequired === 'after_visits' && form.visitThreshold ? form.visitThreshold : null,
    requiredDocuments: form.requiredDocuments.split('\n').map((s) => s.trim()).filter(Boolean),
    submissionMethod: form.submissionMethod || null,
    portalUrl: form.portalUrl || null,
    phone: form.phone || null,
    reviewOrganization: form.reviewOrganization || null,
    typicalTurnaroundDays: form.typicalTurnaroundDays || null,
    followUpIntervalDays: form.followUpIntervalDays || null,
    notes: form.notes || null,
    lastVerifiedDate: form.lastVerifiedDate || null,
  };
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Payer to start a new rule with, usually the current patient's. */
  defaultPayerName?: string | null;
}

export default function PayerAuthRequirementsDialog({ open, onOpenChange, defaultPayerName }: Props) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{ id: number | null; form: FormState } | null>(null);

  const { data: rulesData, isLoading } = useQuery<PayerRequirement[]>({
    queryKey: ['/api/prior-auth-requests/requirements'],
    queryFn: async () => (await apiRequest('GET', '/api/prior-auth-requests/requirements')).json(),
    enabled: open,
  });
  const rules = Array.isArray(rulesData) ? rulesData : [];

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['/api/prior-auth-requests/requirements'] });
    // A changed rule changes what the pre-send check says.
    queryClient.invalidateQueries({ queryKey: ['/api/prior-auth-requests', 'check'] });
  };

  const saveMutation = useMutation({
    mutationFn: async (target: { id: number | null; form: FormState }) => {
      const body = toBody(target.form);
      const res = target.id === null
        ? await apiRequest('POST', '/api/prior-auth-requests/requirements', body)
        : await apiRequest('PATCH', `/api/prior-auth-requests/requirements/${target.id}`, body);
      return res.json();
    },
    onSuccess: () => {
      refresh();
      setEditing(null);
      toast({ title: 'Payer requirement saved' });
    },
    onError: (err) => toast({ title: "Couldn't save", description: errorMessage(err), variant: 'destructive' }),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest('DELETE', `/api/prior-auth-requests/requirements/${id}`);
    },
    onSuccess: () => {
      refresh();
      toast({ title: 'Payer requirement removed' });
    },
    onError: (err) => toast({ title: "Couldn't remove", description: errorMessage(err), variant: 'destructive' }),
  });

  const set = (patch: Partial<FormState>) =>
    setEditing((current) => (current ? { ...current, form: { ...current.form, ...patch } } : current));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setEditing(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Payer requirements</DialogTitle>
          <DialogDescription>
            Record what each payer told you it needs before it will authorize a service. The pre-send
            check uses these. Nothing here is filled in for you, so confirm each one with the payer.
          </DialogDescription>
        </DialogHeader>

        {editing ? (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              saveMutation.mutate(editing);
            }}
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label htmlFor="req-payer">Payer</Label>
                <Input id="req-payer" required value={editing.form.payerName} onChange={(e) => set({ payerName: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="req-cpt">CPT code (blank for every code)</Label>
                <Input id="req-cpt" value={editing.form.cptCode} onChange={(e) => set({ cptCode: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="req-required">Is an authorization needed?</Label>
                <select
                  id="req-required"
                  className={SELECT_CLASS}
                  value={editing.form.authRequired}
                  onChange={(e) => set({ authRequired: e.target.value as PayerRequirement['authRequired'] })}
                >
                  {Object.entries(AUTH_REQUIRED_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </div>
              {editing.form.authRequired === 'after_visits' && (
                <div>
                  <Label htmlFor="req-visits">After how many visits?</Label>
                  <Input id="req-visits" type="number" min={1} value={editing.form.visitThreshold} onChange={(e) => set({ visitThreshold: e.target.value })} />
                </div>
              )}
              <div>
                <Label htmlFor="req-method">How requests are sent</Label>
                <select id="req-method" className={SELECT_CLASS} value={editing.form.submissionMethod} onChange={(e) => set({ submissionMethod: e.target.value })}>
                  <option value="">Not recorded</option>
                  {SUBMISSION_METHODS.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <Label htmlFor="req-reviewer">Reviewed by (if not the payer itself)</Label>
                <Input id="req-reviewer" value={editing.form.reviewOrganization} onChange={(e) => set({ reviewOrganization: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="req-portal">Portal address</Label>
                <Input id="req-portal" type="url" placeholder="https://" value={editing.form.portalUrl} onChange={(e) => set({ portalUrl: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="req-phone">Phone</Label>
                <Input id="req-phone" value={editing.form.phone} onChange={(e) => set({ phone: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="req-turnaround">Usual days to a decision</Label>
                <Input id="req-turnaround" type="number" min={1} value={editing.form.typicalTurnaroundDays} onChange={(e) => set({ typicalTurnaroundDays: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="req-interval">Follow up every (days)</Label>
                <Input id="req-interval" type="number" min={1} placeholder="5" value={editing.form.followUpIntervalDays} onChange={(e) => set({ followUpIntervalDays: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="req-verified">Last confirmed with the payer</Label>
                <Input id="req-verified" type="date" value={editing.form.lastVerifiedDate} onChange={(e) => set({ lastVerifiedDate: e.target.value })} />
              </div>
            </div>
            <div>
              <Label htmlFor="req-docs">Documents the payer asks for (one per line)</Label>
              <Textarea id="req-docs" rows={4} value={editing.form.requiredDocuments} onChange={(e) => set({ requiredDocuments: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="req-notes">Notes</Label>
              <Textarea id="req-notes" rows={2} value={editing.form.notes} onChange={(e) => set({ notes: e.target.value })} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="submit" disabled={saveMutation.isPending}>
                {saveMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Save
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-3">
            {isLoading ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : rules.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No payer requirements recorded yet. Until one is, the pre-send check can only confirm
                the request itself is complete.
              </p>
            ) : (
              <ul className="divide-y rounded-md border">
                {rules.map((rule) => (
                  <li key={rule.id} className="flex items-start gap-3 p-3" data-testid={`payer-requirement-${rule.id}`}>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium">
                        {rule.payerName}
                        <span className="ml-2 font-mono text-xs text-muted-foreground">{rule.cptCode || 'every code'}</span>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {AUTH_REQUIRED_LABELS[rule.authRequired]}
                        {rule.authRequired === 'after_visits' && rule.visitThreshold ? ` (${rule.visitThreshold})` : ''}
                        {' · '}
                        {(rule.requiredDocuments ?? []).length} document{(rule.requiredDocuments ?? []).length === 1 ? '' : 's'}
                        {' · '}
                        {rule.lastVerifiedDate ? `confirmed ${formatDay(rule.lastVerifiedDate)}` : 'not confirmed'}
                      </p>
                    </div>
                    <Button variant="ghost" size="icon" aria-label={`Edit ${rule.payerName}`} onClick={() => setEditing({ id: rule.id, form: formFrom(rule) })}>
                      <Pencil className="w-4 h-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${rule.payerName}`}
                      disabled={deleteMutation.isPending}
                      onClick={() => {
                        if (window.confirm(`Remove the requirements recorded for ${rule.payerName}?`)) deleteMutation.mutate(rule.id);
                      }}
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <Button variant="outline" onClick={() => setEditing({ id: null, form: emptyForm(defaultPayerName ?? '') })}>
              <Plus className="w-4 h-4 mr-2" />
              Add payer requirement
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
