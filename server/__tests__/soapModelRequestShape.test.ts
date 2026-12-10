/**
 * The shape of the note-generation request on each provider.
 *
 * Direct API: claude-sonnet-5-5 and no sampling settings (that model rejects
 * non-default ones). Bedrock: exactly what it was -- claude-sonnet-4-5, which
 * the provider wrapper rewrites to this account's inference profile, with
 * temperature 0.5.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { mockStorage, streamCalls, provider } = vi.hoisted(() => ({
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
  provider: { bedrock: false },
}));

const NOTE = JSON.stringify({
  subjective: 'Patient attended a 45-minute session.',
  objective: 'Patient completed Obstacle Course.',
  assessment: 'Patient participated in the documented activities.',
  plan: 'Continue skilled occupational therapy.',
  cptCodes: [{ code: '97530', name: 'Therapeutic Activities', units: 3, rationale: 'Obstacle Course.' }],
  activityCptPairings: [{ activity: 'Obstacle Course', code: '97530', rationale: 'Functional task.' }],
  billingRationale: 'Codes suggested from the documented activities.',
  auditNotes: ['Session duration 45 minutes.'],
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../utils/phiAiGuard', () => ({ assertPhiAiAllowed: vi.fn() }));
vi.mock('../services/aiProvider', async () => {
  const actual = await vi.importActual<typeof import('../services/aiProvider')>('../services/aiProvider');
  return {
    ...actual,
    isAiConfigured: () => true,
    useBedrock: () => provider.bedrock,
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
              content: [{ type: 'text', text: NOTE }],
            }),
          };
        },
      },
    }),
  };
});

import logger from '../services/logger';
import { toBedrockModel } from '../services/aiProvider';
import {
  generateSoapNoteAndBilling,
  soapModelSettings,
  type AiSoapBillingRequest,
} from '../services/aiSoapBillingService';

const REQUEST = {
  patientId: 7,
  practiceId: 1,
  activities: ['Obstacle Course'],
  mood: '',
  duration: 45,
  location: 'Clinic',
  assessment: { performance: '', assistance: '', strength: '', motorPlanning: '', sensoryRegulation: '' },
  planNextSteps: '',
} as AiSoapBillingRequest;

const SAMPLING_KEYS = ['temperature', 'top_p', 'top_k'];

describe('note-generation request shape, by provider', () => {
  beforeEach(() => {
    streamCalls.length = 0;
    provider.bedrock = false;
    mockStorage.getPatient.mockResolvedValue({ id: 7, practiceId: 1, firstName: 'Mia', lastName: 'Example', dateOfBirth: '2018-01-01' });
    for (const level of ['error', 'warn', 'info'] as const) {
      vi.spyOn(logger, level).mockImplementation(() => undefined as any);
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('direct API: claude-sonnet-5-5 and no sampling settings', async () => {
    const result = await generateSoapNoteAndBilling(REQUEST);

    expect(result.generationMode).toBe('ai');
    expect(streamCalls).toHaveLength(1);
    const params = streamCalls[0];
    expect(params.model).toBe('claude-sonnet-5-5');
    for (const key of SAMPLING_KEYS) expect(params, key).not.toHaveProperty(key);
    // Nothing else about the request moved.
    expect(params.max_tokens).toBe(6000);
    expect(Object.keys(params).sort()).toEqual(['max_tokens', 'messages', 'model', 'system']);
    expect(params.messages).toHaveLength(1);
    expect(params.messages[0].role).toBe('user');
  });

  it('Bedrock: the request is exactly what it was', async () => {
    provider.bedrock = true;
    const result = await generateSoapNoteAndBilling(REQUEST);

    expect(result.generationMode).toBe('ai');
    expect(streamCalls).toHaveLength(1);
    const params = streamCalls[0];
    expect(params.model).toBe('claude-sonnet-4-5');
    expect(params.temperature).toBe(0.5);
    expect(params.max_tokens).toBe(6000);
    expect(Object.keys(params).sort()).toEqual(['max_tokens', 'messages', 'model', 'system', 'temperature']);
    // ...and the provider wrapper still resolves it to the same profile.
    expect(toBedrockModel(params.model)).toBe('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
  });

  it('the two providers differ only in model and temperature', async () => {
    await generateSoapNoteAndBilling(REQUEST);
    provider.bedrock = true;
    await generateSoapNoteAndBilling(REQUEST);

    const [direct, bedrock] = streamCalls;
    const { model: _m1, ...directRest } = direct;
    const { model: _m2, temperature: _t, ...bedrockRest } = bedrock;
    expect(directRest).toEqual(bedrockRest);
  });

  it('soapModelSettings returns the settings for the active provider', () => {
    expect(soapModelSettings()).toEqual({ model: 'claude-sonnet-5-5' });
    provider.bedrock = true;
    expect(soapModelSettings()).toEqual({ model: 'claude-sonnet-4-5', temperature: 0.5 });
  });
});

describe('eval scripts call the direct API with a current model and no sampling settings', () => {
  const requestBlocks = (file: string): string[] => {
    const source = readFileSync(join(__dirname, '..', '..', 'scripts', file), 'utf8');
    return [...source.matchAll(/client\.messages\.create\(\{([\s\S]*?)\n  \}\);/g)].map((m) => m[1]);
  };

  for (const [file, count] of [
    ['eval-soap-generation-pipeline.ts', 1],
    ['eval-soap-generation.ts', 2],
  ] as const) {
    it(`${file}: ${count} request(s)`, () => {
      const blocks = requestBlocks(file);
      expect(blocks).toHaveLength(count);
      for (const block of blocks) {
        expect(block).toContain("model: 'claude-sonnet-5-5'");
        expect(block).not.toContain('claude-sonnet-4-5');
        for (const key of SAMPLING_KEYS) expect(block).not.toMatch(new RegExp(`\\b${key}\\s*:`));
      }
    });
  }
});
