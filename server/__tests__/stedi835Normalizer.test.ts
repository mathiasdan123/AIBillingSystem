/**
 * Mapping Stedi's 835 JSON into the internal remittance shape.
 *
 * The single most consequential thing here is keeping CAS groups apart. CO is
 * the contractual write-off and is NEVER billable to the patient; PR is what
 * the patient actually owes. Patient statements bill from patientResponsibility,
 * so folding CO into it bills the patient the practice's own write-off — the
 * balance-billing bug fixed in patientStatementService, re-entering through the
 * parser instead.
 *
 * Everything is also defensive by design: a shape mismatch must yield an
 * obviously empty remittance, never a confident-looking one with wrong money.
 */
import { describe, it, expect } from 'vitest';
import { normalizeStedi835 } from '../services/stedi835Normalizer';

/** Shaped after Stedi's documented Change-compatible 835 report JSON. */
const REPORT = {
  meta: { transactionId: 'txn-1' },
  transactions: [
    {
      financialInformation: {
        totalActualProviderPaymentAmount: 160,
        checkOrEFTTraceNumber: 'CHK-9001',
        checkIssueOrEFTEffectiveDate: '20260820',
      },
      detailInfo: [
        {
          paymentInfo: [
            {
              correctedPriorityPayer: {
                organizationName: 'Horizon Blue Cross Blue Shield of New Jersey',
                payorId: '22099',
              },
              patientName: { firstName: 'Eliyahu', lastName: 'Stein', memberId: 'M12345' },
              claimPaymentInfo: {
                patientControlNumber: 'CLM-1001',
                totalClaimChargeAmount: 250,
                claimPaymentAmount: 160,
                claimStatementPeriodStart: '20260812',
              },
              serviceLines: [
                {
                  serviceDate: '20260812',
                  servicePaymentInformation: {
                    adjudicatedProcedureCode: '97153',
                    lineItemChargeAmount: 250,
                    lineItemProviderPaymentAmount: 160,
                    allowedAmount: 200,
                  },
                  serviceAdjustments: [
                    {
                      claimAdjustmentGroupCode: 'CO',
                      adjustmentReasonCode1: '45',
                      adjustmentAmount1: 50,
                    },
                    {
                      claimAdjustmentGroupCode: 'PR',
                      adjustmentReasonCode1: '2',
                      adjustmentAmount1: 40,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

describe('normalizeStedi835', () => {
  it('pulls payer, check and total off the envelope', () => {
    const r = normalizeStedi835(REPORT);

    expect(r.payerName).toBe('Horizon Blue Cross Blue Shield of New Jersey');
    expect(r.payerId).toBe('22099');
    expect(r.checkNumber).toBe('CHK-9001');
    expect(r.checkDate).toBe('2026-08-20'); // CCYYMMDD -> ISO
    expect(r.totalPaymentAmount).toBe(160);
  });

  it('keeps CO (write-off) out of patient responsibility', () => {
    const [line] = normalizeStedi835(REPORT).lineItems;

    // $40 PR is the patient's. The $50 CO is the practice's write-off and must
    // never reach a statement.
    expect(line.patientResponsibility).toBe(40);
    expect(line.contractualAdjustment).toBe(50);
  });

  it('maps the service line money and code', () => {
    const [line] = normalizeStedi835(REPORT).lineItems;

    expect(line.cptCode).toBe('97153');
    expect(line.chargedAmount).toBe(250);
    expect(line.paidAmount).toBe(160);
    expect(line.allowedAmount).toBe(200);
    expect(line.serviceDate).toBe('2026-08-12');
    expect(line.patientName).toBe('Eliyahu Stein');
    expect(line.memberId).toBe('M12345');
    // Group and reason together, with the description and the amount under each code:
    // the shape the 835 file parser stores and the remittance page, the denial step and
    // the underpayment review all read.
    expect(line.adjustmentReasonCodes).toEqual([
      { code: 'CO-45', description: 'Contractual Obligations: Charge exceeds fee schedule/maximum allowable/contracted/legislated amount', amount: 50 },
      { code: 'PR-2', description: 'Patient Responsibility: Coinsurance amount', amount: 40 },
    ]);
  });

  it('sums the numbered CAS pairs rather than reading only the first', () => {
    const multi = structuredClone(REPORT) as any;
    multi.transactions[0].detailInfo[0].paymentInfo[0].serviceLines[0].serviceAdjustments = [
      {
        claimAdjustmentGroupCode: 'PR',
        adjustmentReasonCode1: '1',
        adjustmentAmount1: 10,
        adjustmentReasonCode2: '2',
        adjustmentAmount2: 15,
      },
    ];

    const [line] = normalizeStedi835(multi).lineItems;
    // X12 packs up to six reason/amount pairs into one CAS. Reading only the
    // first silently understates what the patient owes.
    expect(line.patientResponsibility).toBe(25);
  });

  it('carries CLP01/CLP07 claim references onto every line item', () => {
    const withPayerRef = structuredClone(REPORT) as any;
    withPayerRef.transactions[0].detailInfo[0].paymentInfo[0].claimPaymentInfo.payerClaimControlNumber =
      'PYR-77';

    const [line] = normalizeStedi835(withPayerRef).lineItems;

    // CLP01 is the claim number WE submitted on the 837 — the deterministic
    // key the auto-matcher links on. Dropping it forces every match back to
    // name-based scoring.
    expect(line.claimReference).toBe('CLM-1001');
    expect(line.payerClaimId).toBe('PYR-77');
  });

  it('still records a claim-level payment that has no service lines', () => {
    const claimOnly = structuredClone(REPORT) as any;
    claimOnly.transactions[0].detailInfo[0].paymentInfo[0].serviceLines = [];

    const r = normalizeStedi835(claimOnly);

    // Dropping it would leave the remittance total unreconcilable against its
    // own line items.
    expect(r.lineItems).toHaveLength(1);
    expect(r.lineItems[0].paidAmount).toBe(160);
  });

  it('returns an empty remittance for an unrecognised shape instead of inventing one', () => {
    for (const junk of [null, {}, { transactions: 'nope' }, { foo: 'bar' }]) {
      const r = normalizeStedi835(junk as any);
      expect(r.lineItems).toEqual([]);
      expect(r.totalPaymentAmount).toBe(0);
      expect(r.payerName).toBe('Unknown Payer');
    }
  });

  it('falls back to the sum of lines when the envelope carries no total', () => {
    const noTotal = structuredClone(REPORT) as any;
    delete noTotal.transactions[0].financialInformation.totalActualProviderPaymentAmount;

    // Never report a total that cannot be accounted for line by line.
    expect(normalizeStedi835(noTotal).totalPaymentAmount).toBe(160);
  });
});

describe('normalizeStedi835 — polled report shape (reports/v2, verified live 2026-09-10)', () => {
  // Mirrors the real envelope: payer at transaction level, TRN trace under
  // paymentAndRemitReassociationDetails, and (for interest-only remits) no
  // detailInfo at all. All values fictional.
  const POLLED_REPORT = {
    meta: { applicationMode: 'production', transactionId: 'txn-test' },
    transactions: [
      {
        controlNumber: '1009',
        financialInformation: {
          checkIssueOrEFTEffectiveDate: '20260909',
          paymentMethodCode: 'ACH',
          totalActualProviderPaymentAmount: 6.29,
        },
        payer: {
          name: 'Cigna',
          payerIdentificationNumber: '62308',
        },
        paymentAndRemitReassociationDetails: {
          checkOrEFTTraceNumber: '260905590004475',
          traceTypeCode: '1',
        },
        providerAdjustments: [
          {
            adjustments: [
              { adjustmentReasonCode: 'L6', providerAdjustmentAmount: -6.29 },
            ],
          },
        ],
      },
    ],
  };

  it('reads payer name and id from the transaction-level payer block', () => {
    const r = normalizeStedi835(POLLED_REPORT as any);
    expect(r.payerName).toBe('Cigna');
    expect(r.payerId).toBe('62308');
  });

  it('reads the EFT trace number from paymentAndRemitReassociationDetails', () => {
    const r = normalizeStedi835(POLLED_REPORT as any);
    expect(r.checkNumber).toBe('260905590004475');
  });

  it('handles an interest-only remit (no detailInfo) without losing the total', () => {
    const r = normalizeStedi835(POLLED_REPORT as any);
    expect(r.totalPaymentAmount).toBe(6.29);
    expect(r.lineItems).toEqual([]);
  });
});

/**
 * The reason codes are stored once and read in four places: the remittance
 * page, the denial step, the payment posting and the underpayment review.
 * All four read the 835 file parser's shape. A list of bare reasons ('45')
 * loses the group, so a contractual adjustment and a patient balance could
 * no longer be told apart downstream.
 */
describe('adjustment reason codes: the shape every reader expects', () => {
  it('matches what the 835 file parser stores for the same adjustments', async () => {
    const { parse835, flattenToLineItems } = await import('../services/edi835Parser');
    const edi = [
      'ISA*00*          *00*          *ZZ*SYNPAYER       *ZZ*PRACTICE       *260820*1200*^*00501*000000001*0*T*:~',
      'GS*HP*SYNPAYER*PRACTICE*20260820*1200*1*X*005010X221A1~',
      'ST*835*0001~',
      'BPR*I*160.00*C*ACH*CCP*01*999999992*DA*123456*1234567890**01*999999993*DA*654321*20260820~',
      'TRN*1*CHK-9001*1234567890~',
      'N1*PR*SYNTHETIC PAYER~',
      'N1*PE*DEMO PRACTICE*XX*1234567890~',
      'CLP*CLM-1001*1*250.00*160.00*40.00*12*PAYER-A~',
      'NM1*QC*1*EXAMPLE*ROWAN****MI*M12345~',
      'SVC*HC:97153*250.00*160.00**1~',
      'DTM*472*20260812~',
      'CAS*CO*45*50.00~',
      'CAS*PR*2*40.00~',
      'SE*12*0001~',
      'GE*1*1~',
      'IEA*1*000000001~',
    ].join('\n');
    const [fromFile] = flattenToLineItems(parse835(edi));
    const [fromReport] = normalizeStedi835(REPORT).lineItems;
    expect(fromReport.adjustmentReasonCodes.map(({ code, description }) => ({ code, description }))).toEqual(fromFile.adjustmentReasonCodes);
  });

  it('carries the amount adjusted under each code, including the numbered repeats of one group', () => {
    const report = JSON.parse(JSON.stringify(REPORT));
    report.transactions[0].detailInfo[0].paymentInfo[0].serviceLines[0].serviceAdjustments = [
      { claimAdjustmentGroupCode: 'co', adjustmentReasonCode1: '45', adjustmentAmount1: 30, adjustmentReasonCode2: '253', adjustmentAmount2: '5.50' },
      { claimAdjustmentGroupCode: 'PR', adjustmentReasonCode1: '1', adjustmentAmount1: 25, adjustmentReasonCode2: '2' },
    ];
    const [line] = normalizeStedi835(report).lineItems;
    expect(line.adjustmentReasonCodes.map(({ code, amount }) => [code, amount])).toEqual([
      ['CO-45', 30],
      ['CO-253', 5.5],
      ['PR-1', 25],
      ['PR-2', 0],
    ]);
    // The money columns are unchanged by this: CO and PR are still kept apart.
    expect(line.contractualAdjustment).toBe(35.5);
    expect(line.patientResponsibility).toBe(25);
    expect(line.adjustmentAmount).toBe(60.5);
  });

  it('an adjustment with no group keeps a bare reason and never invents a group', () => {
    const report = JSON.parse(JSON.stringify(REPORT));
    report.transactions[0].detailInfo[0].paymentInfo[0].serviceLines[0].serviceAdjustments = [
      { adjustmentReasonCode1: '45', adjustmentAmount1: 50 },
    ];
    const [line] = normalizeStedi835(report).lineItems;
    expect(line.adjustmentReasonCodes).toEqual([
      { code: '45', description: 'Charge exceeds fee schedule/maximum allowable/contracted/legislated amount', amount: 50 },
    ]);
  });

  it('the underpayment review tells the write-off from the patient share', async () => {
    const { assessUnderpayment, parseStoredAdjustmentCodes } = await import('../services/underpaymentAnalyzer');
    const [line] = normalizeStedi835(REPORT).lineItems;
    expect(parseStoredAdjustmentCodes(line.adjustmentReasonCodes)).toEqual([
      { code: 'CO-45', groupCode: 'CO', reasonCode: '45', amount: 50 },
      { code: 'PR-2', groupCode: 'PR', reasonCode: '2', amount: 40 },
    ]);
    const assessment = assessUnderpayment({
      adjustments: line.adjustmentReasonCodes.map(({ code, amount }) => ({ code, amount })),
      billedAmount: line.chargedAmount,
      paidAmount: line.paidAmount,
      expectedReimbursement: null,
    });
    expect(assessment.contractualAdjustmentTotal).toBe(50);
    expect(assessment.patientResponsibilityTotal).toBe(40);
    expect(assessment.otherAdjustmentTotal).toBe(0);
  });
});
