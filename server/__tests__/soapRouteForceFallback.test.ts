/**
 * Demo-only forceFallback fixture on POST /api/ai/generate-soap-billing
 * (therapybill-qa #2).
 *
 * The flag exists so the fallback generator (what every practice gets when the
 * AI is unavailable) can be exercised in the demo without taking the AI down.
 * The whole point of these tests is the gate: the flag must reach the service
 * ONLY when the caller's practice is a demo practice. A real practice sending
 * it must get ordinary AI generation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, mockGenerate, mockCheck, mockIncrement } = vi.hoisted(() => ({
  mockStorage: {
    getUser: vi.fn(),
    getPractice: vi.fn(),
  },
  mockGenerate: vi.fn(),
  mockCheck: vi.fn(),
  mockIncrement: vi.fn(),
}));

// The practice limit helpers live in the assistant's route file; stood in
// for here so this file does not load the assistant.
vi.mock('../routes/ai-assistant', () => ({
  checkPracticeRateLimit: mockCheck,
  incrementPracticeUsage: mockIncrement,
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({
  db: { select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })) },
}));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'u1' } };
    next();
  },
}));
vi.mock('../services/aiSoapBillingService', () => ({
  generateSoapNoteAndBilling: mockGenerate,
}));

import aiRouter from '../routes/ai';

const BODY = { patientId: 7, activities: ['Obstacle Course'], duration: 45 };

let app: Express;
beforeEach(() => {
  vi.clearAllMocks();
  app = express();
  app.use(express.json());
  app.use('/api', aiRouter);
  mockStorage.getUser.mockResolvedValue({ id: 'u1', practiceId: 1 });
  mockCheck.mockResolvedValue({ allowed: true, limit: 500, used: 0 });
  mockGenerate.mockResolvedValue({
    subjective: '', objective: '', assessment: '', plan: '',
    cptCodes: [], activityCptPairings: [], timeBlocks: [],
    totalReimbursement: 0, billingRationale: '', generationMode: 'fallback',
  });
});

const optionsPassed = () => mockGenerate.mock.calls[0][1];

describe('POST /api/ai/generate-soap-billing — demo-only forceFallback', () => {
  it('passes forceFallback=true to the service for a DEMO practice', async () => {
    mockStorage.getPractice.mockResolvedValue({ id: 1, isDemo: true });

    await request(app).post('/api/ai/generate-soap-billing').send({ ...BODY, forceFallback: true }).expect(200);

    expect(mockStorage.getPractice).toHaveBeenCalledWith(1);
    expect(optionsPassed().forceFallback).toBe(true);
  });

  it('ignores forceFallback for a REAL practice: the service gets false', async () => {
    mockStorage.getPractice.mockResolvedValue({ id: 1, isDemo: false });

    await request(app).post('/api/ai/generate-soap-billing').send({ ...BODY, forceFallback: true }).expect(200);

    expect(optionsPassed().forceFallback).toBe(false);
  });

  it('ignores forceFallback when the practice row cannot be found', async () => {
    mockStorage.getPractice.mockResolvedValue(undefined);

    await request(app).post('/api/ai/generate-soap-billing').send({ ...BODY, forceFallback: true }).expect(200);

    expect(optionsPassed().forceFallback).toBe(false);
  });

  it('does not set the flag when the body omits it', async () => {
    mockStorage.getPractice.mockResolvedValue({ id: 1, isDemo: true });
    await request(app).post('/api/ai/generate-soap-billing').send(BODY).expect(200);

    expect(optionsPassed().forceFallback).toBe(false);
  });

  it('only accepts a literal boolean true (no "true" strings, no 1)', async () => {
    mockStorage.getPractice.mockResolvedValue({ id: 1, isDemo: true });

    await request(app).post('/api/ai/generate-soap-billing').send({ ...BODY, forceFallback: 'true' }).expect(200);
    // The practice is read once, for its plan; never a second time for the flag.
    expect(mockStorage.getPractice).toHaveBeenCalledTimes(1);
    expect(optionsPassed().forceFallback).toBe(false);
  });
});

describe('POST /api/ai/generate-soap-billing — per-practice daily limit', () => {
  const post = () => request(app).post('/api/ai/generate-soap-billing').send(BODY);

  it("checks the caller's practice against its plan, counts the request, and generates", async () => {
    mockStorage.getPractice.mockResolvedValue({ id: 1, billingPlan: 'starter' });
    await post().expect(200);

    expect(mockCheck).toHaveBeenCalledWith(1, 'starter');
    expect(mockIncrement).toHaveBeenCalledWith(1);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('answers 429 and neither generates nor counts once the practice is over its limit', async () => {
    mockStorage.getPractice.mockResolvedValue({ id: 1, billingPlan: 'starter' });
    mockCheck.mockResolvedValue({ allowed: false, limit: 100, used: 100 });
    const res = await post();

    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ rateLimited: true });
    expect(typeof res.body.message).toBe('string');
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockIncrement).not.toHaveBeenCalled();
  });

  it('uses the practice of the signed-in user, not one named in the body', async () => {
    mockStorage.getUser.mockResolvedValue({ id: 'u1', practiceId: 22 });
    mockStorage.getPractice.mockResolvedValue({ id: 22, billingPlan: null });
    await request(app).post('/api/ai/generate-soap-billing').send({ ...BODY, practiceId: 11 }).expect(200);

    expect(mockCheck).toHaveBeenCalledWith(22, null);
    expect(mockIncrement).toHaveBeenCalledWith(22);
  });

  it('applies the default allowance when the plan cannot be read', async () => {
    mockStorage.getPractice.mockRejectedValue(new Error('synthetic read failure'));
    await post().expect(200);

    expect(mockCheck).toHaveBeenCalledWith(1, null);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('still generates when the limit check itself fails', async () => {
    mockStorage.getPractice.mockResolvedValue({ id: 1, billingPlan: 'starter' });
    mockCheck.mockRejectedValue(new Error('synthetic counter failure'));
    await post().expect(200);

    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('is not reached by a request that fails validation or has no practice', async () => {
    await request(app).post('/api/ai/generate-soap-billing').send({ patientId: 7 }).expect(400);
    mockStorage.getUser.mockResolvedValue({ id: 'u1', practiceId: null });
    await post().expect(403);

    expect(mockCheck).not.toHaveBeenCalled();
    expect(mockIncrement).not.toHaveBeenCalled();
  });
});
