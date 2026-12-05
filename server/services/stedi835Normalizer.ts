/**
 * Map Stedi's 835 report JSON into the internal remittance shape.
 *
 * Stedi returns "the same JSON format as the Change Healthcare Convert Reports
 * APIs", documented as:
 *
 *   transactions[]
 *     .detailInfo[]
 *       .paymentInfo[]                      <- one per CLAIM (CLP)
 *         .claimPaymentInfo                 patientControlNumber, amounts
 *         .patientName                      firstName/lastName/memberId
 *         .correctedPriorityPayer           organizationName, payorId
 *         .serviceLines[]                   <- one per SERVICE LINE (SVC)
 *           .servicePaymentInformation      adjudicatedProcedureCode, amounts
 *           .serviceAdjustments[]           CAS: group code + up to 6 pairs
 *
 * Every accessor here is defensive. A shape mismatch must produce an obviously
 * empty/zero remittance that fails loudly downstream, never a confident-looking
 * one with wrong money in it.
 */

import { getAdjustmentGroupDescription, getReasonCodeDescription } from './edi835Parser';

export interface NormalizedLineItem {
  patientName: string;
  memberId: string | null;
  /**
   * CLP01 patient control number — the claim identifier WE put on the 837
   * (claims.claimNumber or the `CLM{id}` fallback), echoed back by the payer.
   * The deterministic matching key for eraAutoMatchService.
   */
  claimReference: string | null;
  /** CLP07 payer claim control number — the payer's own id for this claim. */
  payerClaimId: string | null;
  /** CLP02 claim status: 1/2/3 processed, 4 denied, 22 reversal. Optional for older callers. */
  claimStatusCode?: string | null;
  serviceDate: string | null;
  cptCode: string | null;
  chargedAmount: number;
  allowedAmount: number | null;
  paidAmount: number;
  adjustmentAmount: number;
  patientResponsibility: number | null;
  contractualAdjustment: number | null;
  /**
   * The same shape the 835 file parser stores and every reader expects:
   * the group and reason together as the code ('CO-45'), its description,
   * and the amount adjusted under that code. A bare reason ('45') only
   * when the report carries no group for the adjustment.
   */
  adjustmentReasonCodes: NormalizedAdjustmentCode[];
  remarkCodes: string[];
}

export interface NormalizedAdjustmentCode {
  code: string;
  description: string;
  amount: number;
}

export interface NormalizedRemittance {
  payerName: string;
  payerId: string | null;
  checkNumber: string | null;
  checkDate: string | null;
  totalPaymentAmount: number;
  lineItems: NormalizedLineItem[];
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
};

const nullableNum = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
};

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** X12 dates arrive as CCYYMMDD; the DB columns are `date`. */
function toIsoDate(value: unknown): string | null {
  if (!value) return null;
  const s = String(value).trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().split('T')[0];
}

/**
 * Sum a CAS adjustment group. Stedi flattens the X12 repeat into numbered
 * pairs (adjustmentReasonCode1..6 / adjustmentAmount1..6) rather than an array.
 */
function readAdjustments(adjustment: any, group: string): { total: number; codes: NormalizedAdjustmentCode[] } {
  let total = 0;
  const codes: NormalizedAdjustmentCode[] = [];
  for (let i = 1; i <= 6; i++) {
    const code = adjustment?.[`adjustmentReasonCode${i}`];
    const amount = adjustment?.[`adjustmentAmount${i}`];
    const value = amount != null && amount !== '' ? num(amount) : 0;
    if (code) {
      const reason = String(code).trim();
      codes.push(
        group
          ? { code: `${group}-${reason}`, description: `${getAdjustmentGroupDescription(group)}: ${getReasonCodeDescription(reason)}`, amount: value }
          : { code: reason, description: getReasonCodeDescription(reason), amount: value },
      );
    }
    total += value;
  }
  return { total, codes };
}

function normalizeServiceLine(
  line: any,
  claim: any,
  patientDisplayName: string,
  memberId: string | null,
): NormalizedLineItem {
  const svc = line?.servicePaymentInformation ?? {};

  let adjustmentTotal = 0;
  let contractual: number | null = null;
  let patientResp: number | null = null;
  const reasonCodes: NormalizedAdjustmentCode[] = [];

  for (const adjustment of arr(line?.serviceAdjustments)) {
    const group = String(adjustment?.claimAdjustmentGroupCode ?? '').trim().toUpperCase();
    const { total, codes } = readAdjustments(adjustment, group);
    adjustmentTotal += total;
    reasonCodes.push(...codes);

    // CO = contractual obligation (the write-off, never billable to the
    // patient). PR = patient responsibility (deductible/coinsurance/copay).
    // Conflating these is how a practice ends up balance-billing a patient for
    // a contractual write-off, which is exactly the bug fixed in
    // patientStatementService — so the two are kept strictly separate here.
    if (group === 'CO') contractual = (contractual ?? 0) + total;
    else if (group === 'PR') patientResp = (patientResp ?? 0) + total;
  }

  const remarkCodes = arr(line?.serviceAdjustments)
    .flatMap((a: any) => arr(a?.remarkCodes))
    .map((c: any) => String(c))
    .filter(Boolean);

  const info = claim?.claimPaymentInfo ?? {};

  return {
    patientName: patientDisplayName,
    memberId,
    claimReference: info?.patientControlNumber ? String(info.patientControlNumber) : null,
    payerClaimId: info?.payerClaimControlNumber ? String(info.payerClaimControlNumber) : null,
    claimStatusCode: info?.claimStatusCode != null && info.claimStatusCode !== '' ? String(info.claimStatusCode) : null,
    serviceDate:
      toIsoDate(line?.serviceDate) ??
      toIsoDate(line?.serviceStartDate) ??
      toIsoDate(claim?.claimPaymentInfo?.claimStatementPeriodStart),
    cptCode: svc?.adjudicatedProcedureCode ? String(svc.adjudicatedProcedureCode) : null,
    chargedAmount: num(svc?.lineItemChargeAmount),
    allowedAmount: nullableNum(svc?.allowedAmount),
    paidAmount: num(svc?.lineItemProviderPaymentAmount),
    adjustmentAmount: adjustmentTotal,
    patientResponsibility: patientResp,
    contractualAdjustment: contractual,
    adjustmentReasonCodes: reasonCodes,
    remarkCodes,
  };
}

/**
 * Flatten a Stedi 835 report into one remittance record plus its line items.
 *
 * `patientControlNumber` (CLP01) is carried on each line item as
 * `claimReference` — it is the claim id WE submitted on the 837, so the
 * auto-matcher can use it as a deterministic key back to claims.claimNumber.
 * `payerClaimControlNumber` (CLP07) rides along as `payerClaimId`.
 */
export function normalizeStedi835(report: any): NormalizedRemittance {
  const lineItems: NormalizedLineItem[] = [];

  let payerName = '';
  let payerId: string | null = null;
  let checkNumber: string | null = null;
  let checkDate: string | null = null;
  let total = 0;

  for (const transaction of arr(report?.transactions)) {
    // Financial info (BPR/TRN) sits at transaction level when present.
    const financial = transaction?.financialInformation ?? {};
    // TRN reassociation: the polled report (reports/v2 .../835, verified live
    // 2026-09-10) carries it at paymentAndRemitReassociationDetails — this is
    // the EFT trace the deposit-reconciliation matcher keys on. Older shapes
    // kept as fallbacks.
    checkNumber =
      checkNumber ??
      (transaction?.paymentAndRemitReassociationDetails?.checkOrEFTTraceNumber ??
        transaction?.reassociationTraceNumber?.checkOrEFTTraceNumber ??
        financial?.checkOrEFTTraceNumber ??
        transaction?.traceNumber ??
        null);
    checkDate = checkDate ?? toIsoDate(financial?.checkIssueOrEFTEffectiveDate);

    // Payer identification lives at transaction level in the polled report
    // (transaction.payer.name / payerIdentificationNumber). The claim-level
    // fallbacks below only fire when detailInfo exists — an interest-only or
    // adjustment-only remit has none, which is how three real remits landed
    // as "Unknown Payer" with no trace on 2026-09-10.
    const topPayer = transaction?.payer ?? {};
    if (!payerName && topPayer?.name) payerName = String(topPayer.name);
    if (!payerId && topPayer?.payerIdentificationNumber) {
      payerId = String(topPayer.payerIdentificationNumber);
    }

    const transactionTotal = nullableNum(financial?.totalActualProviderPaymentAmount);
    if (transactionTotal != null) total += transactionTotal;

    for (const detail of arr(transaction?.detailInfo)) {
      for (const claim of arr(detail?.paymentInfo)) {
        const payer = claim?.correctedPriorityPayer ?? detail?.payerIdentification ?? {};
        if (!payerName && payer?.organizationName) payerName = String(payer.organizationName);
        if (!payerId && payer?.payorId) payerId = String(payer.payorId);

        const name = claim?.patientName ?? {};
        const displayName =
          [name?.firstName, name?.lastName].filter(Boolean).join(' ').trim() || 'Unknown';
        const memberId = name?.memberId ? String(name.memberId) : null;

        const serviceLines = arr(claim?.serviceLines);

        if (serviceLines.length === 0) {
          // A claim-level-only payment still carries money. Record it as a
          // single line rather than dropping it, or the remittance total will
          // not reconcile against the sum of its lines.
          const info = claim?.claimPaymentInfo ?? {};
          lineItems.push({
            patientName: displayName,
            memberId,
            claimReference: info?.patientControlNumber ? String(info.patientControlNumber) : null,
            payerClaimId: info?.payerClaimControlNumber ? String(info.payerClaimControlNumber) : null,
            claimStatusCode: info?.claimStatusCode != null && info.claimStatusCode !== '' ? String(info.claimStatusCode) : null,
            serviceDate: toIsoDate(info?.claimStatementPeriodStart),
            cptCode: null,
            chargedAmount: num(info?.totalClaimChargeAmount),
            allowedAmount: null,
            paidAmount: num(info?.claimPaymentAmount),
            adjustmentAmount: 0,
            patientResponsibility: nullableNum(info?.patientResponsibilityAmount),
            contractualAdjustment: null,
            adjustmentReasonCodes: [],
            remarkCodes: [],
          });
          continue;
        }

        for (const line of serviceLines) {
          lineItems.push(normalizeServiceLine(line, claim, displayName, memberId));
        }
      }
    }
  }

  // If the envelope carried no explicit total, fall back to the sum of what we
  // actually parsed. Never report a total we cannot account for line by line.
  if (total === 0 && lineItems.length > 0) {
    total = lineItems.reduce((sum, item) => sum + item.paidAmount, 0);
  }

  return {
    payerName: payerName || 'Unknown Payer',
    payerId,
    checkNumber: checkNumber ? String(checkNumber) : null,
    checkDate,
    totalPaymentAmount: Math.round(total * 100) / 100,
    lineItems,
  };
}
