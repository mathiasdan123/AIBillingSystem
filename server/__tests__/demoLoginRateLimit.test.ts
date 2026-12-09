/**
 * The demo sign-in limiter itself (middleware/rate-limiter.ts): ten requests
 * per fifteen minutes per client address, then 429 with Retry-After.
 * Runs on the in-memory store (no Redis in tests).
 */
import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../services/redisClient', () => ({
  getRedisClient: () => null,
  isRedisReady: () => false,
  isRedisConfigured: () => false,
}));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { demoLoginLimiter } from '../middleware/rate-limiter';

function buildApp() {
  const app = express();
  // Lets each test stand in for a different client address.
  app.set('trust proxy', 1);
  let reached = 0;
  app.post('/api/demo-login', demoLoginLimiter, (_req, res) => { reached++; res.json({ ok: true }); });
  return { app, reached: () => reached };
}

const from = (app: express.Express, ip: string) => request(app).post('/api/demo-login').set('X-Forwarded-For', ip);

describe('demoLoginLimiter', () => {
  it('lets ten requests from one address through, then answers 429', async () => {
    const { app, reached } = buildApp();
    for (let i = 0; i < 10; i++) {
      expect((await from(app, '203.0.113.10')).status, `request ${i + 1}`).toBe(200);
    }
    const refused = await from(app, '203.0.113.10');
    expect(refused.status).toBe(429);
    expect(refused.body.error).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(15 * 60);
    expect(reached()).toBe(10);
  });

  it('counts each address separately', async () => {
    const { app } = buildApp();
    for (let i = 0; i < 11; i++) await from(app, '203.0.113.20');
    expect((await from(app, '203.0.113.20')).status).toBe(429);
    expect((await from(app, '203.0.113.21')).status).toBe(200);
  });
});
