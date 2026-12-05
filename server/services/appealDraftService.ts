/**
 * One drafting path for appeal letters.
 *
 * The Create Appeal flow and the automatic denial pipeline both draft
 * through here, so a letter is built the same way whoever asked for it:
 * the practice's real letterhead, the procedure and diagnosis codes as
 * billed, grounding from the records that exist, unsupported assertions
 * stripped, a filing deadline with a recorded basis, and "ready" only when
 * the readiness check passes. A draft that is not ready stays a draft.
 */
import { storage } from '../storage';
import { appealGenerator } from '../aiAppealGenerator';
import {
  type AppealGrounding,
  type AppealGroundingInputs,
  assessAppealReadiness,
  buildAppealGrounding,
  computeAppealDeadline,
  defaultAppealGroundingLookups,
  emptyAppealGrounding,
  filterUnsupportedKeyArguments,
  stripUnsupportedAppealAssertions,
} from './appealGroundingService';
import logger from './logger';

type CodeRef = { code: string; description: string };

/**
 * The claim's lines with the codes as billed. A line item stores the id of
 * a code row; the letter must carry the code itself. A code that cannot be
 * resolved is left out, never replaced by its row id.
 */
async function resolveLineItems(claimId: number) {
  const lineItems: any[] = (await storage.getClaimLineItems(claimId)) || [];
  const s = storage as any;
  const byId = async (needed: boolean, load: unknown): Promise<Map<number, CodeRef>> => {
    const map = new Map<number, CodeRef>();
    if (!needed || typeof load !== 'function') return map;
    try {
      for (const row of (await (load as () => Promise<any[]>).call(storage)) || []) {
        if (row?.id != null && row?.code) map.set(row.id, { code: String(row.code), description: String(row.description ?? '') });
      }
    } catch (error) {
      logger.warn('Appeal draft: code list could not be loaded', { claimId, error: error instanceof Error ? error.message : String(error) });
    }
    return map;
  };
  const cpt = await byId(lineItems.some((i) => i.cptCodeId != null), s.getCptCodes);
  const icd = await byId(lineItems.some((i) => i.icd10CodeId != null), s.getIcd10Codes);
  return lineItems.map((item: any) => ({
    cptCode: item.cptCodeId != null ? cpt.get(item.cptCodeId) : undefined,
    icd10Code: item.icd10CodeId != null ? icd.get(item.icd10CodeId) : undefined,
    units: item.units || 1,
    amount: item.amount || '0',
  }));
}

/**
 * Everything the letter generator and the readiness check need for one
 * claim: the practice letterhead, the patient identifiers, the line items,
 * and the grounding (what records exist + what the biller entered).
 * `userId` is whoever is preparing the appeal; an automatic draft has none
 * and the letter is then left without a signer name for the biller to add.
 */
export async function buildAppealLetterContext(params: {
  practiceId: number;
  claim: any;
  inputs: AppealGroundingInputs;
  userId?: string | null;
}) {
  const { practiceId, claim, inputs, userId } = params;
  const patient = claim.patientId ? await storage.getPatient(claim.patientId) : null;
  const formattedLineItems = await resolveLineItems(claim.id);
  // The rendered letter is sent to a payer and must identify the billing
  // provider. Placeholders only if the row is missing, and the readiness
  // check then refuses to call the letter ready.
  const practiceRecord = await storage.getPractice(practiceId);
  let providerName: string | null = null;
  if (userId && typeof (storage as any).getUser === 'function') {
    try {
      const user = await (storage as any).getUser(userId);
      const full = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim();
      providerName = full || null;
    } catch {
      providerName = null;
    }
  }
  const practice = {
    name: practiceRecord?.name ?? 'Practice',
    npi: practiceRecord?.npi ?? null,
    address: practiceRecord?.address ?? null,
    phone: practiceRecord?.phone ?? null,
    providerName,
  };
  const patientData = patient ? {
    firstName: patient.firstName,
    lastName: patient.lastName,
    dateOfBirth: patient.dateOfBirth,
    insuranceProvider: patient.insuranceProvider,
    insuranceId: patient.insuranceId,
  } : { firstName: 'Unknown', lastName: 'Patient', dateOfBirth: null, insuranceProvider: null, insuranceId: null };

  const grounding: AppealGrounding = await buildAppealGrounding(
    { practiceId, patientId: claim.patientId, claim, inputs },
    defaultAppealGroundingLookups(storage),
  );
  let planBenefits: any = null;
  if (claim.patientId && typeof (storage as any).getPatientPlanBenefits === 'function') {
    try {
      planBenefits = await (storage as any).getPatientPlanBenefits(claim.patientId);
    } catch {
      planBenefits = null;
    }
  }
  return { patient, practiceRecord, practice, patientData, formattedLineItems, grounding, planBenefits };
}

export type AppealLetterContext = Awaited<ReturnType<typeof buildAppealLetterContext>>;

export function appealReadinessFor(ctx: AppealLetterContext, claim: any, letter: string | null | undefined, denialDate: string | null | undefined) {
  return assessAppealReadiness({
    letter,
    practice: ctx.practice,
    patient: ctx.patient,
    claim,
    grounding: ctx.grounding,
    denialDate,
  });
}

/**
 * Draft an appeal for a denied claim: context, letter, grounding filter,
 * deadline and readiness. Nothing is stored here; `appealFields` is what
 * the caller passes to storage.createAppeal with its own notes. A failure
 * to build the context or the letter is not thrown: the result then has no
 * letter and is not ready, and the readiness issues say why.
 */
export async function prepareAppealDraft(params: {
  practiceId: number;
  claim: any;
  inputs: AppealGroundingInputs;
  userId?: string | null;
  /** A deadline the biller typed; it wins and is recorded as manual. */
  manualDeadline?: string | null;
}) {
  const { practiceId, claim, inputs, userId } = params;
  let ctx: AppealLetterContext | null = null;
  let appealResult: Awaited<ReturnType<typeof appealGenerator.generateAppeal>> | null = null;
  try {
    ctx = await buildAppealLetterContext({ practiceId, claim, inputs, userId });
    appealResult = await appealGenerator.generateAppeal(
      { ...claim, denialReason: claim.denialReason || 'No reason provided' },
      ctx.formattedLineItems,
      ctx.patientData,
      ctx.practice,
      ctx.grounding,
    );
  } catch (aiError) {
    logger.error('Error generating AI appeal', { error: aiError instanceof Error ? aiError.message : String(aiError) });
  }
  const grounding = ctx?.grounding ?? emptyAppealGrounding(inputs);

  // Belt and braces: whatever generated the letter, nothing unsupported
  // reaches the stored text or the structured arguments.
  const appealLetter = appealResult ? stripUnsupportedAppealAssertions(appealResult.appealLetter, grounding) : null;
  const keyArguments = appealResult ? filterUnsupportedKeyArguments(appealResult.keyArguments, grounding) : null;

  // Deadline: denial date + a window with a recorded source.
  const basis = computeAppealDeadline({
    denialDate: inputs.denialDate,
    planBenefits: ctx?.planBenefits,
    practice: ctx?.practiceRecord as any,
  });
  const manualDeadline = params.manualDeadline ? String(params.manualDeadline).slice(0, 10) : null;

  // "Ready" is earned, not assumed: no placeholders, identifiers present,
  // clinical records on file, denial date known, no unsupported assertion.
  const readiness = ctx
    ? appealReadinessFor(ctx, claim, appealLetter, inputs.denialDate)
    : { ready: false, issues: ['Letter context could not be loaded'] };

  const status: 'ready' | 'draft' = appealLetter && readiness.ready ? 'ready' : 'draft';
  const appealFields = {
    claimId: claim.id as number,
    practiceId,
    appealLevel: 'initial',
    status,
    denialCategory: appealResult?.denialCategory || null,
    deadlineDate: manualDeadline ?? basis.deadlineDate,
    denialDate: inputs.denialDate ?? null,
    deadlineSource: manualDeadline ? 'manual' : basis.source,
    deadlinePolicyDays: manualDeadline ? null : basis.policyDays,
    groundingInputs: inputs as any,
    readinessIssues: readiness.issues as any,
    appealedAmount: claim.totalAmount,
    appealLetter,
    // Persist the structured arguments so future appeals for the same payer
    // and denial category can learn from outcomes.
    keyArguments: keyArguments as any,
    supportingDocs: [] as any[],
  };
  return { ctx, appealResult, appealLetter, keyArguments, basis, manualDeadline, readiness, grounding, status, appealFields };
}
