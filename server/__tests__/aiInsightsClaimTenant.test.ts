/**
 * GET /api/ai-insights/claim/:id: the claim must belong to the caller's
 * practice. Another practice's claim answers exactly like a missing one (404,
 * same body) and no insight lookup runs. Storage and services are mocked.
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { mockStorage, mockLearning, auth } = vi.hoisted(() => ({
  mockStorage: { getClaim: vi.fn() },
  mockLearning: { getRecommendationsForClaim: vi.fn(), generateInsights: vi.fn() },
  auth: { practiceId: 22 as number | undefined },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../services/aiLearningService', () => mockLearning);
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-77' } };
    req.userPracticeId = auth.practiceId;
    req.userRole = 'admin';
    next();
  },
}));

import router from '../routes/ai-insights';

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/ai-insights', router);
  return a;
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.practiceId = 22;
  mockStorage.getClaim.mockImplementation(async (id: number) =>
    ({ 5: { id: 5, practiceId: 22 }, 80: { id: 80, practiceId: 11 } } as any)[id]);
  mockLearning.getRecommendationsForClaim.mockResolvedValue([{ id: 1 }]);
});

describe('GET /api/ai-insights/claim/:id', () => {
  it('returns insights for the caller\'s own claim', async () => {
    const res = await request(app()).get('/api/ai-insights/claim/5');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ insights: [{ id: 1 }] });
  });

  it('another practice\'s claim answers like a missing one and looks nothing up', async () => {
    const foreign = await request(app()).get('/api/ai-insights/claim/80');
    const missing = await request(app()).get('/api/ai-insights/claim/9999');
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(mockLearning.getRecommendationsForClaim).not.toHaveBeenCalled();
  });

  it('a caller with no practice is refused', async () => {
    auth.practiceId = undefined;
    const res = await request(app()).get('/api/ai-insights/claim/5');
    expect(res.status).toBe(403);
    expect(mockLearning.getRecommendationsForClaim).not.toHaveBeenCalled();
  });

  it('a non-numeric id is still a 400', async () => {
    const res = await request(app()).get('/api/ai-insights/claim/abc');
    expect(res.status).toBe(400);
  });
});
