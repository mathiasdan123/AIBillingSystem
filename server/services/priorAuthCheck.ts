/**
 * Prior authorization pre-send check.
 *
 * Looks at a request the practice is about to send to a payer and says what
 * is missing or likely to get it sent back, before anyone submits it. It
 * compares the request with:
 *
 *   - what the request itself must carry (member, provider, service, dates);
 *   - the payer requirement the PRACTICE recorded for this payer and code
 *     (prior_auth_requirements). TherapyBill supplies no payer rules of its
 *     own, so a payer with nothing on file is reported as "not on file",
 *     never as "no authorization needed";
 *   - authorizations and requests already on file for the patient.
 *
 * Everything here is a pure function of its input: no database, no clock
 * other than the `today` it is given. The data is gathered by
 * priorAuthRequestService.
 */

export type FindingSeverity = 'blocker' | 'warning' | 'info';

export interface CheckFinding {
  code: string;
  severity: FindingSeverity;
  message: string;
}

export interface RequirementRule {
  id: number;
  insuranceId: number | null;
  payerName: string;
  cptCode: string | null;
  authRequired: string;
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

export interface CheckInput {
  /** YYYY-MM-DD. Passed in so the check gives the same answer for the same input. */
  today: string;
  request: {
    id?: number | null;
    cptCode: string | null;
    diagnosisCode: string | null;
    requestedUnits: number | null;
    requestedStartDate: string | null;
    requestedEndDate: string | null;
    attachedDocuments: string[];
    hasLetter: boolean;
  };
  patient: {
    firstName: string | null;
    lastName: string | null;
    dateOfBirth: string | null;
    memberId: string | null;
    payerName: string | null;
  };
  practice: {
    name: string | null;
    npi: string | null;
    taxId: string | null;
    address: string | null;
    phone: string | null;
  };
  /** The rule matched for this payer and code, or null when none is on file. */
  rule: RequirementRule | null;
  /** Active authorizations already on file for this patient. */
  activeAuthorizations: Array<{
    cptCode: string | null;
    startDate: string;
    endDate: string;
    authorizationNumber: string | null;
  }>;
  /** Other requests for this patient that have not been decided. */
  openRequests: Array<{ id: number; cptCode: string; status: string }>;
}

export interface CheckResult {
  /** True when nothing blocks sending. Warnings do not block. */
  ready: boolean;
  findings: CheckFinding[];
  /** The rule the check used, so the screen can show where to send the request. */
  rule: RequirementRule | null;
}

/** A rule older than this is flagged: payer requirements change. */
export const RULE_STALE_AFTER_DAYS = 180;

/** Used for the follow-up date when a rule gives no interval. */
export const DEFAULT_FOLLOW_UP_INTERVAL_DAYS = 5;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && ISO_DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function present(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/** Whole days from a to b (b - a), both YYYY-MM-DD. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** `date` plus `days`, as YYYY-MM-DD. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Payer names compared without case, punctuation or spacing. */
export function normalizePayerName(name: string | null | undefined): string {
  return (name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function normalizeDocument(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * The rule that applies to a payer and code. A rule matches when its payer
 * is the same directory entry (insuranceId) or has the same name. A rule for
 * the exact code wins over a rule for every code; among equals the most
 * recently verified wins.
 */
export function matchRequirement(
  rules: RequirementRule[],
  target: { insuranceId?: number | null; payerName?: string | null; cptCode?: string | null },
): RequirementRule | null {
  const wantedName = normalizePayerName(target.payerName);
  const wantedCode = (target.cptCode ?? '').trim().toUpperCase();
  const samePayer = (rule: RequirementRule) =>
    (target.insuranceId != null && rule.insuranceId === target.insuranceId) ||
    (wantedName !== '' && normalizePayerName(rule.payerName) === wantedName);

  const candidates = rules.filter((rule) => {
    if (!samePayer(rule)) return false;
    const ruleCode = (rule.cptCode ?? '').trim().toUpperCase();
    return ruleCode === '' || ruleCode === wantedCode;
  });
  if (candidates.length === 0) return null;

  const rank = (rule: RequirementRule) => ((rule.cptCode ?? '').trim() === '' ? 0 : 1);
  candidates.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(b) - rank(a);
    return (b.lastVerifiedDate ?? '').localeCompare(a.lastVerifiedDate ?? '');
  });
  return candidates[0];
}

/** Days to wait before the first follow-up, from the rule or the default. */
export function followUpIntervalFor(rule: RequirementRule | null): number {
  const days = rule?.followUpIntervalDays;
  return typeof days === 'number' && days > 0 ? days : DEFAULT_FOLLOW_UP_INTERVAL_DAYS;
}

export function checkPriorAuthRequest(input: CheckInput): CheckResult {
  const findings: CheckFinding[] = [];
  const add = (severity: FindingSeverity, code: string, message: string) => {
    findings.push({ code, severity, message });
  };
  const { request, patient, practice, rule, today } = input;

  // ── The patient and their coverage ────────────────────────────────
  if (!present(patient.firstName) || !present(patient.lastName)) {
    add('blocker', 'patient_name_missing', 'The patient’s full name is missing.');
  }
  if (!present(patient.dateOfBirth)) {
    add('blocker', 'patient_dob_missing', 'The patient’s date of birth is missing.');
  }
  if (!present(patient.memberId)) {
    add('blocker', 'member_id_missing', 'The patient has no insurance member ID on file.');
  }
  if (!present(patient.payerName)) {
    add('blocker', 'payer_missing', 'The patient has no insurance company on file.');
  }

  // ── The requesting provider ───────────────────────────────────────
  if (!present(practice.npi)) {
    add('blocker', 'npi_missing', 'The practice NPI is missing. Add it in practice settings.');
  }
  if (!present(practice.taxId)) {
    add('warning', 'tax_id_missing', 'The practice tax ID is missing. Most payers ask for it.');
  }
  if (!present(practice.address)) {
    add('warning', 'practice_address_missing', 'The practice address is missing.');
  }
  if (!present(practice.phone)) {
    add('warning', 'practice_phone_missing', 'The practice phone number is missing. The payer needs a number to call back.');
  }

  // ── The service being requested ───────────────────────────────────
  if (!present(request.cptCode)) {
    add('blocker', 'cpt_missing', 'No CPT code is entered.');
  }
  if (!present(request.diagnosisCode)) {
    add('blocker', 'diagnosis_missing', 'No diagnosis code is entered.');
  }
  if (!(typeof request.requestedUnits === 'number' && Number.isInteger(request.requestedUnits) && request.requestedUnits > 0)) {
    add('blocker', 'units_invalid', 'The number of visits or units requested must be a whole number above zero.');
  }

  const start = request.requestedStartDate;
  const end = request.requestedEndDate;
  const startOk = isIsoDate(start);
  const endOk = isIsoDate(end);
  if (!startOk) add('blocker', 'start_date_missing', 'No start date is entered for the requested period.');
  if (!endOk) add('blocker', 'end_date_missing', 'No end date is entered for the requested period.');
  if (startOk && endOk && daysBetween(start, end) < 0) {
    add('blocker', 'dates_reversed', 'The end date is before the start date.');
  }
  if (startOk && daysBetween(today, start) < 0) {
    add('warning', 'start_in_past', 'The start date has already passed. Payers often refuse to authorize visits that already happened.');
  }

  // ── What the payer asks for ───────────────────────────────────────
  if (!rule) {
    add(
      'warning',
      'no_rule_on_file',
      present(patient.payerName)
        ? `No requirements are on file for ${patient.payerName}. Confirm with the payer what they need, then record it under Payer requirements.`
        : 'No payer requirements are on file. Confirm with the payer what they need.',
    );
  } else {
    if (rule.authRequired === 'no') {
      add('info', 'rule_says_not_required', `Your record for ${rule.payerName} says no authorization is needed for this service.`);
    } else if (rule.authRequired === 'unknown') {
      add('warning', 'rule_unknown', `Your record for ${rule.payerName} does not say whether an authorization is needed.`);
    } else if (rule.authRequired === 'after_visits' && rule.visitThreshold != null) {
      add('info', 'rule_after_visits', `${rule.payerName} needs an authorization after ${rule.visitThreshold} visits.`);
    }

    if (!rule.lastVerifiedDate) {
      add('warning', 'rule_never_verified', `The requirements for ${rule.payerName} have no “last confirmed” date.`);
    } else if (isIsoDate(rule.lastVerifiedDate) && daysBetween(rule.lastVerifiedDate, today) > RULE_STALE_AFTER_DAYS) {
      add(
        'warning',
        'rule_stale',
        `The requirements for ${rule.payerName} were last confirmed on ${rule.lastVerifiedDate}. Payer rules change; confirm them again.`,
      );
    }

    const attached = new Set(request.attachedDocuments.map(normalizeDocument));
    for (const doc of rule.requiredDocuments ?? []) {
      if (!present(doc)) continue;
      if (!attached.has(normalizeDocument(doc))) {
        add('blocker', 'document_missing', `${rule.payerName} asks for “${doc}”, which is not marked as ready.`);
      }
    }

    if (startOk && rule.typicalTurnaroundDays != null && rule.typicalTurnaroundDays > 0) {
      const lead = daysBetween(today, start);
      if (lead >= 0 && lead < rule.typicalTurnaroundDays) {
        add(
          'warning',
          'short_lead_time',
          `${rule.payerName} usually takes about ${rule.typicalTurnaroundDays} days to decide, and the start date is ${lead} day${lead === 1 ? '' : 's'} away.`,
        );
      }
    }
  }

  if (!request.hasLetter) {
    add('warning', 'letter_missing', 'No letter of medical necessity is saved with this request.');
  }

  // ── What is already on file for this patient ──────────────────────
  const code = (request.cptCode ?? '').trim().toUpperCase();
  if (startOk && endOk && code !== '') {
    for (const auth of input.activeAuthorizations) {
      const authCode = (auth.cptCode ?? '').trim().toUpperCase();
      if (authCode !== '' && authCode !== code) continue;
      const overlaps = auth.startDate <= end && auth.endDate >= start;
      if (overlaps) {
        add(
          'warning',
          'overlaps_active_auth',
          `An active authorization${auth.authorizationNumber ? ` (${auth.authorizationNumber})` : ''} already covers ${auth.startDate} to ${auth.endDate}. If this is a renewal, start after it ends or say so in the request.`,
        );
        break;
      }
    }
  }
  const duplicate = input.openRequests.find(
    (other) => other.id !== request.id && other.cptCode.trim().toUpperCase() === code && code !== '',
  );
  if (duplicate) {
    add('warning', 'open_request_exists', 'Another request for this patient and code is still open.');
  }

  return {
    ready: !findings.some((f) => f.severity === 'blocker'),
    findings,
    rule,
  };
}
