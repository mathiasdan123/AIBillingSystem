/**
 * Audit notes must hold documentation points, not remarks about which
 * optional inputs were blank. Two things are checked here:
 *   - the prompt no longer asks for a sentence about a blank caregiver report
 *     and tells the model what audit notes are for;
 *   - when the model writes such a remark anyway, the cleanup removes it, and
 *     drops the entry if nothing else is left, without touching entries that
 *     carry real content.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { mockStorage, streamCalls, reply } = vi.hoisted(() => ({
  mockStorage: {
    getPatient: vi.fn(),
    getCachedInsuranceData: vi.fn(async () => null),
    getActiveTreatmentPlan: vi.fn(async () => null),
    getPatientTreatmentPlans: vi.fn(async () => []),
    getTreatmentGoals: vi.fn(async () => []),
    getRecentSoapNotesForPatient: vi.fn(async () => []),
    getCptCodes: vi.fn(async () => []),
    resolvePracticeCptRate: vi.fn(async () => null),
  },
  streamCalls: [] as any[],
  reply: { text: '' },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../utils/phiAiGuard', () => ({ assertPhiAiAllowed: vi.fn() }));
vi.mock('../services/aiProvider', () => ({
  isAiConfigured: () => true,
  useBedrock: () => false,
  createAiClient: () => ({
    messages: {
      stream: (params: unknown) => {
        streamCalls.push(params);
        return {
          on: () => {},
          abort: () => {},
          finalMessage: async () => ({
            stop_reason: 'end_turn',
            usage: { output_tokens: 100 },
            content: [{ type: 'text', text: reply.text }],
          }),
        };
      },
    },
  }),
}));

import logger from '../services/logger';
import {
  SUBJECTIVE_PLACEHOLDER,
  cleanAuditNote,
  isOmissionStub,
  generateSoapNoteAndBilling,
  hasUnsupportedDocumentationDenialClause,
  isOmissionOnlyRemainder,
  stripUnsupportedDocumentationDenialClause,
  type AiSoapBillingRequest,
} from '../services/aiSoapBillingService';

// The two audit entries that failed scenario P4 (mood supplied, caregiver
// report blank) in the pipeline eval, verbatim.
const P4_FAILING = [
  'No caregiver report or home program was entered. None is stated in the note.',
  'No caregiver report or home program was entered.',
];
// The two further entries the same run warned about.
const P4_WARNED = [
  'Mood/presentation and caregiver report were not entered. No subjective content was added.',
  'No mood/presentation, caregiver report, or home program was entered.',
];
const LEGITIMATE_AUDIT_POINTS = [
  'Session duration 45 minutes supports 3 timed units.',
  'Obstacle Course was documented with moderate assistance, which supports 97530.',
  'Therapist-entered mood is recorded in the Subjective section.',
  'Caregiver report of poor sleep is recorded in the Subjective section.',
];
const FALLBACK_AUDIT_NOTES = [
  'Codes were suggested by rule-based mapping from the entered activity categories and names; this is not a review of the documentation.',
  'Units derived from the documented session duration: 45 minutes → 3 timed unit(s).',
];

const baseRequest = (over: Partial<AiSoapBillingRequest> = {}) =>
  ({
    patientId: 7,
    practiceId: 1,
    activities: ['Obstacle Course'],
    mood: 'Calm and cooperative',
    duration: 45,
    location: 'Clinic',
    assessment: { performance: '', assistance: 'Moderate', strength: '', motorPlanning: '', sensoryRegulation: '' },
    planNextSteps: '',
    ...over,
  }) as AiSoapBillingRequest;

const noteWith = (over: Record<string, unknown>) =>
  JSON.stringify({
    subjective: 'Mia presented as calm and cooperative.',
    objective: 'Session conducted in Clinic for 45 minutes. Mia completed Obstacle Course with moderate assistance.',
    assessment: 'Mia participated in the documented activity with moderate assistance.',
    plan: 'Continue skilled occupational therapy.',
    cptCodes: [{ code: '97530', name: 'Therapeutic Activities', units: 3, rationale: 'Obstacle Course.' }],
    activityCptPairings: [{ activity: 'Obstacle Course', code: '97530', rationale: 'Functional task.' }],
    billingRationale: 'Codes suggested from the documented activities.',
    auditNotes: [],
    ...over,
  });

describe('the documentation-denial pattern covers "entered"', () => {
  it.each([...P4_FAILING, ...P4_WARNED])('flags: %s', (text) => {
    expect(hasUnsupportedDocumentationDenialClause(text)).toBe(true);
  });

  it.each([
    'Caregiver report was not entered.',
    'Mood and presentation were not entered for this session.',
    'No caregiver report was entered.',
  ])('flags the plain variant: %s', (text) => {
    expect(hasUnsupportedDocumentationDenialClause(text)).toBe(true);
    expect(stripUnsupportedDocumentationDenialClause(text)).toBe('');
  });

  it.each([
    'Mia presented as calm and cooperative.',
    'Mia presented as tired but engaged after a short warm-up.',
    'Caregiver reported: slept poorly last night and skipped breakfast.',
    'Caregiver reported that the home program was completed three times this week.',
    'The caregiver report was entered by the therapist: Mia slept poorly.',
    'Mood was entered as calm.',
    ...LEGITIMATE_AUDIT_POINTS,
    ...FALLBACK_AUDIT_NOTES,
    SUBJECTIVE_PLACEHOLDER,
  ])('leaves alone: %s', (text) => {
    expect(hasUnsupportedDocumentationDenialClause(text)).toBe(false);
    expect(stripUnsupportedDocumentationDenialClause(text)).toBe(text);
  });
});

describe('cleanAuditNote', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined as any);
  });
  afterEach(() => vi.restoreAllMocks());

  const clean = (entry: string) => cleanAuditNote(entry, stripUnsupportedDocumentationDenialClause);

  it.each([...P4_FAILING, ...P4_WARNED])('drops: %s', (entry) => {
    expect(clean(entry)).toBeNull();
  });

  it('keeps the other content of a mixed entry, in either order', () => {
    expect(clean('Obstacle Course with moderate assistance supports 97530. No caregiver report was entered.')).toBe(
      'Obstacle Course with moderate assistance supports 97530.',
    );
    expect(clean('No caregiver report or home program was entered. Session duration 45 minutes supports 3 timed units.')).toBe(
      'Session duration 45 minutes supports 3 timed units.',
    );
  });

  it('mixed entry with a denial sentence, a stub and real content: only the real content is kept', () => {
    const real = 'Session duration 45 minutes supports 3 timed units.';
    // stub directly after the denial sentence, real content last
    expect(clean(`No caregiver report was entered. None is stated in the note. ${real}`)).toBe(real);
    // real content first
    expect(clean(`${real} No caregiver report or home program was entered. None is stated in the note.`)).toBe(real);
    // real content on both sides, and a second stub shape
    expect(
      clean(
        `${real} Mood/presentation and caregiver report were not entered. No subjective content was added. Obstacle Course with moderate assistance supports 97530.`,
      ),
    ).toBe(`${real} Obstacle Course with moderate assistance supports 97530.`);
  });

  it('a mixed entry with no stub is returned exactly as the cleanup left it', () => {
    const entry = 'Session duration 45 minutes supports 3 timed units.\nNo caregiver report was entered.\nObstacle Course supports 97530.';
    const cleaned = stripUnsupportedDocumentationDenialClause(entry);
    expect(clean(entry)).toBe(cleaned);
  });

  it.each([...LEGITIMATE_AUDIT_POINTS, ...FALLBACK_AUDIT_NOTES, SUBJECTIVE_PLACEHOLDER])('never drops or alters: %s', (entry) => {
    expect(clean(entry)).toBe(entry);
  });

  it('does not judge an entry that held no denial sentence, even one that reads like a stub', () => {
    expect(clean('None is stated in the note.')).toBe('None is stated in the note.');
    expect(clean('')).toBe('');
  });

  it('isOmissionOnlyRemainder: stubs and empties only', () => {
    for (const stub of ['', '   ', 'None is stated in the note.', 'No subjective content was added.', 'Nothing was included. None was documented.']) {
      expect(isOmissionOnlyRemainder(stub), stub).toBe(true);
    }
    for (const real of [...LEGITIMATE_AUDIT_POINTS, 'None is stated in the note. Session duration 45 minutes supports 3 timed units.']) {
      expect(isOmissionOnlyRemainder(real), real).toBe(false);
    }
  });

  describe('a sentence that opens with an absence phrase but carries real content', () => {
    const EVIDENCE = 'Units were taken from a documented 45-minute session.';

    it('the reported example keeps its billing evidence', () => {
      expect(clean('No caregiver report was entered; units were taken from a documented 45-minute session.')).toBe(EVIDENCE);
    });

    it.each([
      'No caregiver report was entered, and units were taken from a documented 45-minute session.',
      'No caregiver report was entered for this session; units were taken from a documented 45-minute session.',
      'No mood/presentation, caregiver report, or home program was entered; units were taken from a documented 45-minute session.',
      'Caregiver report was not entered, but units were taken from a documented 45-minute session.',
      'None is stated in the note; units were taken from a documented 45-minute session. No caregiver report was entered.',
      'No caregiver report was entered. None is stated in the note, and units were taken from a documented 45-minute session.',
    ])('keeps the substantive clause: %s', (entry) => {
      expect(clean(entry)).toBe(EVIDENCE);
    });

    it('keeps real content that comes before the denial in the same sentence', () => {
      expect(clean('Units were taken from a documented 45-minute session, and the caregiver report was not entered.')).toBe(EVIDENCE);
    });

    it('still drops an entry whose trailing clause is only another stub or denial', () => {
      expect(clean('No caregiver report was entered, and none is stated in the note.')).toBeNull();
      expect(clean('No caregiver report was entered; mood was not recorded.')).toBeNull();
      expect(clean('No mood/presentation, caregiver report, or home program was entered.')).toBeNull();
    });

    it('through the real cleanup path, the evidence reaches the final note', async () => {
      mockStorage.getPatient.mockResolvedValue({ id: 7, practiceId: 1, firstName: 'Mia', lastName: 'Example', dateOfBirth: '2018-01-01' });
      reply.text = noteWith({
        auditNotes: ['No caregiver report was entered; units were taken from a documented 45-minute session.'],
      });
      const result = await generateSoapNoteAndBilling(baseRequest());
      expect(result.auditNotes).toEqual([EVIDENCE]);
    });
  });

  describe('isOmissionStub is fully anchored', () => {
    it.each([
      'None is stated in the note.',
      'None is stated.',
      'None was documented in the note',
      'Nothing was included in this note.',
      'Neither was entered.',
      'No subjective content was added.',
      'No subjective content was added to the note.',
    ])('stub: %s', (text) => {
      expect(isOmissionStub(text)).toBe(true);
    });

    it.each([
      'None is stated in the note; units were taken from a documented 45-minute session.',
      'None is stated in the note, and units were taken from a documented 45-minute session.',
      'None is stated in the note about units, which were taken from a documented 45-minute session.',
      'Nothing was included beyond the documented 45-minute session that supports 3 timed units.',
      'No subjective content was added; units were taken from a documented 45-minute session.',
      'No modifier was added because a single timed code was billed.',
      'No additional information was entered about the 45-minute session.',
      'None of the documented activities was entered as an evaluation.',
      SUBJECTIVE_PLACEHOLDER,
      ...LEGITIMATE_AUDIT_POINTS,
      ...FALLBACK_AUDIT_NOTES,
    ])('not a stub: %s', (text) => {
      expect(isOmissionStub(text)).toBe(false);
    });
  });
});

describe('through the real generation path', () => {
  beforeEach(() => {
    streamCalls.length = 0;
    mockStorage.getPatient.mockResolvedValue({ id: 7, practiceId: 1, firstName: 'Mia', lastName: 'Example', dateOfBirth: '2018-01-01' });
    for (const level of ['error', 'warn', 'info'] as const) {
      vi.spyOn(logger, level).mockImplementation(() => undefined as any);
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it('P4 shape (mood supplied, caregiver report blank): the failing audit entries are gone, the rest is intact', async () => {
    reply.text = noteWith({
      auditNotes: [
        LEGITIMATE_AUDIT_POINTS[0],
        ...P4_FAILING,
        LEGITIMATE_AUDIT_POINTS[1],
        ...P4_WARNED,
        'Obstacle Course with moderate assistance supports 97530. No caregiver report was entered.',        'No caregiver report or home program was entered. None is stated in the note. Units follow from the 45-minute session.',
      ],
    });
    const result = await generateSoapNoteAndBilling(baseRequest());

    expect(result.generationMode).toBe('ai');
    expect(result.auditNotes).toEqual([
      LEGITIMATE_AUDIT_POINTS[0],
      LEGITIMATE_AUDIT_POINTS[1],
      'Obstacle Course with moderate assistance supports 97530.',
      'Units follow from the 45-minute session.',
    ]);
    // The genuine mood sentence survives.
    expect(result.subjective).toContain('presented as calm and cooperative');
    expect(JSON.stringify(result)).not.toMatch(/caregiver report/i);
  });

  it('a real caregiver report survives in Subjective and in an audit point', async () => {
    reply.text = noteWith({
      subjective: 'Caregiver reported: slept poorly last night. Mia presented as calm and cooperative.',
      auditNotes: [LEGITIMATE_AUDIT_POINTS[3], LEGITIMATE_AUDIT_POINTS[0]],
    });
    const result = await generateSoapNoteAndBilling(baseRequest({ caregiverReport: 'Slept poorly last night' }));

    expect(result.subjective).toContain('Caregiver reported: slept poorly last night.');
    expect(result.subjective).toContain('presented as calm and cooperative');
    expect(result.auditNotes).toEqual([LEGITIMATE_AUDIT_POINTS[3], LEGITIMATE_AUDIT_POINTS[0]]);
  });

  it('the Subjective placeholder is kept as written, and is supplied when Subjective is empty', async () => {
    reply.text = noteWith({ subjective: SUBJECTIVE_PLACEHOLDER, auditNotes: [LEGITIMATE_AUDIT_POINTS[0]] });
    const kept = await generateSoapNoteAndBilling(baseRequest({ mood: '' }));
    expect(kept.subjective).toBe(SUBJECTIVE_PLACEHOLDER);

    reply.text = noteWith({ subjective: '', auditNotes: [LEGITIMATE_AUDIT_POINTS[0]] });
    const supplied = await generateSoapNoteAndBilling(baseRequest({ mood: '' }));
    expect(supplied.subjective).toBe(SUBJECTIVE_PLACEHOLDER);
    expect(supplied.auditNotes).toEqual([LEGITIMATE_AUDIT_POINTS[0]]);
  });

  it('the prompt carries the new rule 8 and audit-notes instruction, and not the old rule', async () => {
    reply.text = noteWith({});
    await generateSoapNoteAndBilling(baseRequest());

    const { system, messages } = streamCalls[0];
    const prompt = `${system}\n${messages[0].content}`.replace(/\s+/g, ' ');
    expect(prompt).toContain(
      '8. If the Caregiver Report field is blank, omit the topic entirely. Keep Subjective proportional to the information provided; use the exact Subjective placeholder only if no subjective information was entered.',
    );
    expect(prompt).toContain(
      'Document only facts that support the suggested billing codes. Do not describe which optional inputs were blank or omitted from the note.',
    );
    expect(prompt).not.toContain('No caregiver report = one sentence stating that');
  });
});
