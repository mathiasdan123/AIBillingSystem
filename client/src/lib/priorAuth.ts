/**
 * Shared types and small helpers for the prior authorization request screens.
 * Shapes match /api/prior-auth-requests.
 */

export type PriorAuthStatus = 'draft' | 'submitted' | 'pending_info' | 'approved' | 'denied' | 'withdrawn';

export interface PriorAuthRequestView {
  id: number;
  patientId: number;
  patientName: string;
  payerName: string | null;
  cptCode: string;
  diagnosisCode: string;
  requestedUnits: number;
  requestedStartDate: string | null;
  requestedEndDate: string | null;
  frequency: string | null;
  status: PriorAuthStatus;
  attachedDocuments: string[] | null;
  hasLetter: boolean;
  letter?: string | null;
  submissionMethod: string | null;
  submittedDate: string | null;
  payerReferenceNumber: string | null;
  nextFollowUpDate: string | null;
  lastFollowUpDate: string | null;
  followUpCount: number;
  decisionDate: string | null;
  deniedReason: string | null;
  treatmentAuthorizationId: number | null;
  daysOverdue: number | null;
}

export interface PriorAuthEvent {
  id: number;
  eventType: string;
  note: string | null;
  contactMethod: string | null;
  createdAt: string | null;
}

export interface PayerRequirement {
  id: number;
  insuranceId: number | null;
  payerName: string;
  cptCode: string | null;
  authRequired: 'yes' | 'no' | 'after_visits' | 'unknown';
  visitThreshold: number | null;
  requiredDocuments: string[] | null;
  submissionMethod: string | null;
  portalUrl: string | null;
  phone: string | null;
  reviewOrganization: string | null;
  typicalTurnaroundDays: number | null;
  followUpIntervalDays: number | null;
  notes: string | null;
  lastVerifiedDate: string | null;
}

export interface CheckFinding {
  code: string;
  severity: 'blocker' | 'warning' | 'info';
  message: string;
}

export interface CheckResult {
  ready: boolean;
  findings: CheckFinding[];
  rule: PayerRequirement | null;
}

export const SUBMISSION_METHODS: Array<{ value: string; label: string }> = [
  { value: 'portal', label: 'Payer portal' },
  { value: 'phone', label: 'Phone' },
  { value: 'fax', label: 'Fax' },
  { value: 'email', label: 'Email' },
  { value: 'mail', label: 'Mail' },
  { value: 'other', label: 'Other' },
];

export const STATUS_LABELS: Record<PriorAuthStatus, string> = {
  draft: 'Draft',
  submitted: 'Sent, waiting on payer',
  pending_info: 'Payer asked for more',
  approved: 'Approved',
  denied: 'Denied',
  withdrawn: 'Withdrawn',
};

export const EVENT_LABELS: Record<string, string> = {
  created: 'Request created',
  submitted: 'Sent to payer',
  follow_up: 'Follow-up',
  info_requested: 'Payer asked for more information',
  approved: 'Approved',
  denied: 'Denied',
  withdrawn: 'Withdrawn',
  note: 'Note',
};

/** apiRequest throws `"409: {json}"`; this pulls the server's message out of it. */
export function errorMessage(err: unknown, fallback = 'Please try again.'): string {
  const raw = err instanceof Error ? err.message : '';
  const body = raw.replace(/^\d{3}:\s*/, '');
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed.message === 'string' && parsed.message !== '') return parsed.message;
  } catch {
    // Not JSON: fall through.
  }
  return body && body.length < 200 ? body : fallback;
}

/** YYYY-MM-DD shown as "Jan 5, 2027", without shifting the day across time zones. */
export function formatDay(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  if (!m) return '—';
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function followUpLabel(daysOverdue: number | null): string {
  if (daysOverdue === null) return 'No follow-up date';
  if (daysOverdue === 0) return 'Follow up today';
  if (daysOverdue > 0) return `${daysOverdue} day${daysOverdue === 1 ? '' : 's'} overdue`;
  const ahead = -daysOverdue;
  return `Follow up in ${ahead} day${ahead === 1 ? '' : 's'}`;
}
