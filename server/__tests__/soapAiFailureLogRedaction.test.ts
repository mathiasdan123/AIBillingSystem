/**
 * When note generation fails, the log line says that it failed and why in
 * fixed words. It never carries the patient: not the id, and not anything an
 * upstream error message or an unreadable reply happens to quote.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { mockStorage, script } = vi.hoisted(() => ({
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
  /** Either an error to throw from stream(), or reply texts consumed per call. */
  script: { throwThis: null as unknown, replies: [] as string[] },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../utils/phiAiGuard', () => ({ assertPhiAiAllowed: vi.fn() }));
vi.mock('../services/aiProvider', () => ({
  isAiConfigured: () => true,
  useBedrock: () => false,
  createAiClient: () => ({
    messages: {
      stream: () => {
        if (script.throwThis) throw script.throwThis;
        const text = script.replies.shift() ?? '';
        const handlers: Record<string, Array<(t: string) => void>> = {};
        return {
          on: (event: string, fn: (t: string) => void) => {
            (handlers[event] ??= []).push(fn);
          },
          abort: () => {},
          finalMessage: async () => {
            for (const fn of handlers.text ?? []) fn(text);
            return { stop_reason: 'end_turn', usage: { output_tokens: 10 }, content: [{ type: 'text', text }] };
          },
        };
      },
    },
  }),
}));

import logger from '../services/logger';
import { generateSoapNoteAndBilling, type AiSoapBillingRequest } from '../services/aiSoapBillingService';

const PATIENT_ID = 918273;
const PATIENT = {
  id: PATIENT_ID,
  practiceId: 1,
  firstName: 'Zephyrine',
  lastName: 'Quillfeather',
  dateOfBirth: '2017-03-09',
};
const IDENTIFIERS = [String(PATIENT_ID), 'Zephyrine', 'Quillfeather', '2017-03-09'];
const REQUEST = {
  patientId: PATIENT_ID,
  practiceId: 1,
  activities: ['Obstacle Course'],
  mood: '',
  duration: 45,
  location: 'Clinic',
  assessment: { performance: '', assistance: '', strength: '', motorPlanning: '', sensoryRegulation: '' },
  planNextSteps: '',
} as AiSoapBillingRequest;

describe('SOAP generation failure logging carries no patient identifier', () => {
  let spies: Array<ReturnType<typeof vi.spyOn>>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const everythingLogged = () => JSON.stringify(spies.map((s) => s.mock.calls));

  beforeEach(() => {
    script.throwThis = null;
    script.replies = [];
    mockStorage.getPatient.mockResolvedValue(PATIENT);
    errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined as any);
    spies = [
      errorSpy,
      vi.spyOn(logger, 'warn').mockImplementation(() => undefined as any),
      vi.spyOn(logger, 'info').mockImplementation(() => undefined as any),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'log').mockImplementation(() => {}),
    ];
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('an upstream error that quotes the patient in its message, code and attached request', async () => {
    const upstream: any = new Error(
      `400 invalid request for patient ${PATIENT_ID} Zephyrine Quillfeather born 2017-03-09`,
    );
    upstream.status = 400;
    upstream.code = `patient-${PATIENT_ID}`;
    upstream.request = { body: JSON.stringify({ patientId: PATIENT_ID, name: 'Zephyrine Quillfeather' }) };
    upstream.error = { message: `Zephyrine Quillfeather ${PATIENT_ID}` };
    script.throwThis = upstream;

    const result = await generateSoapNoteAndBilling(REQUEST);

    expect(result.fallbackReason).toBe('ai_call_failed');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][1]).toEqual({
      fallbackReason: 'ai_call_failed',
      summary: 'The AI request did not complete.',
      status: 400,
      code: 'Error',
      practiceId: 1,
    });
    const logged = everythingLogged();
    for (const id of IDENTIFIERS) expect(logged, id).not.toContain(id);
    expect(logged).not.toContain('patientId');
  });

  it('a reply that cannot be read and itself names the patient, on both attempts', async () => {
    const unreadable = `{ subjective: "Zephyrine Quillfeather (${PATIENT_ID}), born 2017-03-09, attended." `;
    script.replies = [unreadable, unreadable];

    const result = await generateSoapNoteAndBilling(REQUEST);

    expect(result.fallbackReason).toBe('ai_output_unparseable');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][1]).toEqual({
      fallbackReason: 'ai_output_unparseable',
      summary: 'The AI output could not be read as a note.',
      status: undefined,
      code: 'SoapAiOutputError',
      attempts: 2,
      practiceId: 1,
    });
    const logged = everythingLogged();
    for (const id of IDENTIFIERS) expect(logged, id).not.toContain(id);
    expect(logged).not.toContain('patientId');
  });
});
