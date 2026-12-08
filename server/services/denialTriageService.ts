/**
 * Denial triage.
 *
 * A fixed rule table, no AI. It reads what the payer sent on the remittance
 * (835 claim status, adjustment group and reason code) and gives a denial a
 * verdict and a suggested next step, so that only a denial worth appealing
 * gets an appeal draft. A duplicate of a claim that was already processed, a
 * patient balance or a claim sent to the wrong payer is not a dispute, and a
 * letter arguing otherwise would be inaccurate.
 *
 * The verdict is a suggestion. The biller decides, and can still create an
 * appeal by hand for any denied claim.
 *
 * Reason codes are X12 claim adjustment reason codes (CARC). A code not in
 * the table is treated as an appeal candidate, which is what happened to
 * every denial before this table existed.
 */

/** Bump when the table changes, so a stored verdict says which rules produced it. */
export const DENIAL_TRIAGE_RULES_VERSION = 3;

export type DenialVerdict =
  | 'duplicate'
  | 'patient_responsibility'
  | 'contractual'
  | 'correct_and_resend'
  | 'coverage'
  | 'appeal_candidate'
  | 'takeback';

/** How the verdict was reached. 'manual' is a verdict the biller set in place of the table's. */
export type TriageBasis = 'claim_status' | 'reason_code' | 'unlisted_code' | 'no_code' | 'manual';

/** The verdicts a biller can set on a denied claim. A takeback and a contractual adjustment are not denials. */
export const OVERRIDE_VERDICTS = [
  'appeal_candidate',
  'correct_and_resend',
  'coverage',
  'duplicate',
  'patient_responsibility',
] as const satisfies readonly DenialVerdict[];

export interface TriageCode {
  /** As received: 'CO-197', or a bare '197' when the source carries no group. */
  code: string;
  /** CO, PR, OA, PI, CR, or null when the source carries no group. */
  group: string | null;
  reason: string;
  verdict: DenialVerdict;
  /** False when the code is not in the table and fell to the default. */
  listed: boolean;
}

export interface DenialTriage {
  verdict: DenialVerdict;
  label: string;
  nextStep: string;
  /**
   * Whether an appeal draft is prepared: for an appeal candidate, and for a
   * mix of codes where at least one is in the appeal row of the table.
   */
  draftAppeal: boolean;
  codes: TriageCode[];
  /** The codes point to more than one verdict; the biller should look at each. */
  mixed: boolean;
  basis: TriageBasis;
  rulesVersion: number;
}

export interface TriageInput {
  /** 835 CLP02: 1/2/3 processed, 4 denied, 22 reversal of a previous payment. */
  claimStatusCode?: string | null;
  /** `['CO-197']`, `['197']` or `[{ code: 'CO-197' }]`. */
  adjustmentReasonCodes?: unknown;
}

const CLAIM_STATUS_REVERSAL = '22';
/**
 * 835 CLP02 values that mean the payer adjudicated the claim: processed as
 * primary, secondary or tertiary (1, 2, 3), or processed and forwarded (19, 20,
 * 21). Denied (4), reversal (22), a missing status or anything else is not.
 */
const PROCESSED_STATUSES = new Set(['1', '2', '3', '19', '20', '21']);

interface Rule {
  reasons: string[];
  /** When set, the rule applies to these groups only. A code with no group is accepted. */
  groups?: string[];
  /** When true, the rule applies only to a claim the payer processed (see PROCESSED_STATUSES). */
  processedOnly?: boolean;
  verdict: DenialVerdict;
}

/**
 * The table. Order does not matter: a reason code appears once.
 *   18             exact duplicate claim or service
 *   1, 2, 3        deductible, coinsurance, copayment
 *   45             charge exceeds the fee schedule or contracted amount
 *   4, 11, 16      modifier, diagnosis, or missing information
 *   22, 27, 109    another payer may cover it; coverage ended; not this payer
 *   29, 50, 97, 197  timely filing, medical necessity, bundling, authorization
 */
const RULES: Rule[] = [
  { reasons: ['18'], verdict: 'duplicate' },
  { reasons: ['1', '2', '3'], groups: ['PR'], verdict: 'patient_responsibility' },
  { reasons: ['45'], groups: ['CO'], processedOnly: true, verdict: 'contractual' },
  { reasons: ['4', '11', '16'], verdict: 'correct_and_resend' },
  { reasons: ['22', '27', '109'], verdict: 'coverage' },
  { reasons: ['29', '50', '97', '197'], verdict: 'appeal_candidate' },
];

const VERDICT_TEXT: Record<DenialVerdict, { label: string; nextStep: string }> = {
  duplicate: {
    label: 'Duplicate',
    nextStep: 'Confirm the original claim was processed. If it was, close this one. No appeal draft was prepared.',
  },
  patient_responsibility: {
    label: 'Patient responsibility',
    nextStep: 'The payer assigned this amount to the patient. Bill the patient. This is not a payer dispute.',
  },
  contractual: {
    label: 'Contractual adjustment',
    nextStep: 'No action. This is the adjustment agreed with the payer. The patient is not billed for it.',
  },
  correct_and_resend: {
    label: 'Correct and resend',
    nextStep: 'Reopen the claim, correct what the payer flagged and resend it as a corrected claim. No appeal draft was prepared.',
  },
  coverage: {
    label: 'Coverage or other payer',
    nextStep: 'Re-check eligibility for the date of service and bill the correct payer. No appeal draft was prepared.',
  },
  appeal_candidate: {
    label: 'Appeal candidate',
    nextStep: 'Review the appeal draft and decide whether to send it.',
  },
  takeback: {
    label: 'Takeback',
    nextStep: 'Compare the reversal with the original payment before posting anything.',
  },
};

/**
 * When the codes on a denial disagree, the verdict that names the first
 * thing to check wins. If one of the codes is in the appeal row of the
 * table, an appeal draft is still prepared alongside that verdict, so the
 * part that can be disputed is not lost behind the first fix.
 */
const PRECEDENCE: DenialVerdict[] = [
  'duplicate',
  'coverage',
  'correct_and_resend',
  'appeal_candidate',
  'patient_responsibility',
  'contractual',
];

const GROUPS = new Set(['CO', 'PR', 'OA', 'PI', 'CR']);

/** 'CO-197' -> { group: 'CO', reason: '197' }; '197' -> { group: null, reason: '197' }. */
function splitCode(raw: string): { code: string; group: string | null; reason: string } | null {
  const code = raw.trim().toUpperCase();
  if (!code) return null;
  const grouped = /^([A-Z]{2})-?\s*([A-Z]?\d+)$/.exec(code);
  if (grouped && GROUPS.has(grouped[1])) {
    return { code: `${grouped[1]}-${grouped[2]}`, group: grouped[1], reason: grouped[2] };
  }
  if (/^[A-Z]?\d+$/.test(code)) return { code, group: null, reason: code };
  return null;
}

/** The distinct reason codes in whatever shape the remittance stored them. */
export function normalizeReasonCodes(raw: unknown): Array<{ code: string; group: string | null; reason: string }> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Array<{ code: string; group: string | null; reason: string }> = [];
  for (const entry of raw) {
    const text =
      typeof entry === 'string' || typeof entry === 'number'
        ? String(entry)
        : entry && typeof entry === 'object' && (entry as any).code != null
          ? String((entry as any).code)
          : '';
    const parsed = splitCode(text);
    if (!parsed || seen.has(parsed.code)) continue;
    seen.add(parsed.code);
    out.push(parsed);
  }
  return out;
}

/**
 * Reason codes written into a denial reason by the remittance path, such as
 * "CO-197: Contractual Obligations: Precertification absent". Only codes with
 * a group are read: a bare number in free text may be a claim status code
 * from a status check, which is a different code list.
 */
export function reasonCodesFromText(text: string | null | undefined): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const pattern = /\b(CO|PR|OA|PI|CR)-([A-Z]?\d+)\b/g;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(String(text))) !== null) found.add(`${m[1]}-${m[2]}`);
  return Array.from(found);
}

function verdictForCode(
  code: { group: string | null; reason: string },
  processed: boolean,
): { verdict: DenialVerdict; listed: boolean } {
  for (const rule of RULES) {
    if (!rule.reasons.includes(code.reason)) continue;
    if (rule.groups && code.group && !rule.groups.includes(code.group)) continue;
    if (rule.processedOnly && !processed) continue;
    return { verdict: rule.verdict, listed: true };
  }
  return { verdict: 'appeal_candidate', listed: false };
}

const NO_DRAFT_NOTE = ' No appeal draft was prepared.';
const ALSO_APPEAL_NOTE =
  ' One of the reason codes can be appealed, so an appeal draft was also prepared. Review it and decide whether to send it.';
const MIXED_NOTE = ' The payer gave more than one reason code; check each.';

/**
 * The suggested next step for a verdict from the table. When an appeal draft
 * goes with a verdict that is not an appeal candidate, the text says so in
 * place of "No appeal draft was prepared."
 */
export function nextStepFor(verdict: DenialVerdict, options: { mixed?: boolean; draftAppeal?: boolean } = {}): string {
  const text = VERDICT_TEXT[verdict].nextStep;
  const alsoAppeal = options.draftAppeal === true && verdict !== 'appeal_candidate';
  const step = alsoAppeal ? `${text.replace(NO_DRAFT_NOTE, '')}${ALSO_APPEAL_NOTE}` : text;
  return options.mixed ? `${step}${MIXED_NOTE}` : step;
}

/** A code from the appeal row of the table. A code the table does not list is not one. */
function isAppealCode(code: TriageCode): boolean {
  return code.listed && code.verdict === 'appeal_candidate';
}

function build(verdict: DenialVerdict, codes: TriageCode[], basis: TriageBasis, mixed: boolean): DenialTriage {
  const text = VERDICT_TEXT[verdict];
  // A takeback is not a denial: nothing is drafted for it whatever codes it carries.
  const draftAppeal = verdict === 'appeal_candidate' || (verdict !== 'takeback' && mixed && codes.some(isAppealCode));
  return {
    verdict,
    label: text.label,
    nextStep: nextStepFor(verdict, { mixed, draftAppeal }),
    draftAppeal,
    codes,
    mixed,
    basis,
    rulesVersion: DENIAL_TRIAGE_RULES_VERSION,
  };
}

/** The verdict for one denial. Pure: same input, same answer. */
export function triageDenial(input: TriageInput): DenialTriage {
  const status = String(input.claimStatusCode ?? '').trim();
  const processed = PROCESSED_STATUSES.has(status);
  const codes: TriageCode[] = normalizeReasonCodes(input.adjustmentReasonCodes).map((c) => ({
    ...c,
    ...verdictForCode(c, processed),
  }));

  if (status === CLAIM_STATUS_REVERSAL) return build('takeback', codes, 'claim_status', false);
  if (codes.length === 0) return build('appeal_candidate', codes, 'no_code', false);

  const verdicts = new Set(codes.map((c) => c.verdict));
  const verdict = PRECEDENCE.find((v) => verdicts.has(v)) ?? 'appeal_candidate';
  const decidedByListedCode = codes.some((c) => c.verdict === verdict && c.listed);
  return build(verdict, codes, decidedByListedCode ? 'reason_code' : 'unlisted_code', verdicts.size > 1);
}

/** "Duplicate (CO-18)" or "Appeal candidate (no reason code)". */
export function describeTriage(triage: DenialTriage): string {
  const codes = triage.codes.map((c) => c.code).join(', ');
  return `${triage.label} (${codes || 'no reason code'})`;
}

/** What is kept on the claim event, so a later run reads the verdict instead of guessing again. */
export interface StoredTriage {
  verdict: DenialVerdict;
  codes: string[];
  draftAppeal: boolean;
  basis: TriageBasis;
  mixed: boolean;
  rulesVersion: number;
  source: string | null;
  /** Set when a biller chose the verdict: who, and why in their words. */
  overriddenBy?: string | null;
  note?: string | null;
}

/** The label and the suggested next step for a verdict. */
export function verdictText(verdict: DenialVerdict): { label: string; nextStep: string } {
  return VERDICT_TEXT[verdict];
}

/** The next step shown for a verdict the biller set, where the table's wording would not fit. */
const MANUAL_NEXT_STEP: Partial<Record<DenialVerdict, string>> = {
  appeal_candidate: 'Create the appeal from the claim, review the letter and decide whether to send it.',
};

/**
 * A verdict the biller set, as the pipeline and the claim page read it. The
 * reason codes are kept for reference; they no longer decide anything.
 */
export function triageFromStored(stored: StoredTriage): DenialTriage {
  const manual = stored.basis === 'manual';
  const text = VERDICT_TEXT[stored.verdict];
  const codes: TriageCode[] = normalizeReasonCodes(stored.codes).map((c) => ({ ...c, ...verdictForCode(c, false) }));
  return {
    verdict: stored.verdict,
    label: text.label,
    nextStep: manual
      ? MANUAL_NEXT_STEP[stored.verdict] || text.nextStep
      : nextStepFor(stored.verdict, { mixed: stored.mixed, draftAppeal: stored.draftAppeal }),
    // A biller who calls a denial an appeal candidate writes the appeal through
    // the Create Appeal flow; nothing is drafted for them unasked.
    draftAppeal: manual ? false : stored.draftAppeal,
    codes,
    mixed: stored.mixed,
    basis: stored.basis,
    rulesVersion: stored.rulesVersion,
  };
}

export function toStoredTriage(triage: DenialTriage, source?: string | null): StoredTriage {
  return {
    verdict: triage.verdict,
    codes: triage.codes.map((c) => c.code),
    draftAppeal: triage.draftAppeal,
    basis: triage.basis,
    mixed: triage.mixed,
    rulesVersion: triage.rulesVersion,
    source: source ?? null,
  };
}

/**
 * The verdict recorded for the claim's current submission, if any. Events
 * arrive oldest first. A reopen or a new submission starts a new round, so a
 * verdict from an earlier denial of the same claim is not carried forward.
 */
export function storedTriageFromEvents(
  events: Array<{ eventType?: string | null; metadata?: unknown }> | null | undefined,
): StoredTriage | null {
  let stored: StoredTriage | null = null;
  for (const event of events ?? []) {
    if (event.eventType === 'reopened' || event.eventType === 'submitted') {
      stored = null;
      continue;
    }
    const triage = (event.metadata as any)?.triage;
    if (triage && typeof triage.verdict === 'string' && triage.verdict in VERDICT_TEXT && Array.isArray(triage.codes)) {
      stored = {
        verdict: triage.verdict,
        codes: triage.codes.map((c: unknown) => String(c)),
        draftAppeal: triage.draftAppeal === true,
        basis: triage.basis ?? 'no_code',
        mixed: triage.mixed === true,
        rulesVersion: Number(triage.rulesVersion) || 0,
        source: triage.source ?? null,
        ...(triage.basis === 'manual'
          ? { overriddenBy: triage.overriddenBy ?? null, note: triage.note ?? null }
          : {}),
      };
    }
  }
  return stored;
}
