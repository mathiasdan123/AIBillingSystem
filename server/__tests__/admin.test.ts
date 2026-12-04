/**
 * Tests for server/routes/admin.ts
 *
 * Covers:
 *  - POST /api/admin/cache/clear  — platform admin only
 *  - GET  /api/admin/cache/stats  — platform admin only
 *  - POST /api/admin/hard-delete-expired — platform admin only
 *  - GET  /api/admin/payer-integrations  — requires admin or billing role;
 *    the caller's own practice, without the stored secret
 *  - POST /api/admin/payer-integrations/:name/health-check — the caller's own practice
 *  - POST /api/admin/payer-credentials  — requires admin or billing role
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

// ---------------------------------------------------------------------------
// Storage mock — use vi.hoisted so the object is available when vi.mock hoists
// ---------------------------------------------------------------------------
const mockStorage = vi.hoisted(() => ({
  getUser: vi.fn(),
  getAllPayerCredentialsList: vi.fn(),
  upsertPayerCredentials: vi.fn(),
  getPayerCredentials: vi.fn(),
  updatePayerHealthStatus: vi.fn(),
  createAuditLog: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: mockStorage }));

// ---------------------------------------------------------------------------
// Cache service mock
// ---------------------------------------------------------------------------
const mockCache = vi.hoisted(() => ({
  clear: vi.fn().mockResolvedValue(undefined),
  getStats: vi.fn().mockReturnValue({ backend: 'memory', memoryEntries: 42 }),
}));

vi.mock('../services/cacheService', () => ({ cache: mockCache }));

// ---------------------------------------------------------------------------
// Scheduler mock (used by hard-delete route)
// ---------------------------------------------------------------------------
vi.mock('../scheduler', () => ({
  triggerHardDeletionNow: vi.fn().mockResolvedValue({ deletedCount: 0, errors: [] }),
}));

// ---------------------------------------------------------------------------
// StediAdapter mock
// ---------------------------------------------------------------------------
vi.mock('../payer-integrations/adapters/payers/StediAdapter', () => ({
  StediAdapter: vi.fn().mockImplementation(() => ({
    healthCheck: vi.fn().mockResolvedValue({ healthy: true, latencyMs: 5 }),
  })),
}));

// ---------------------------------------------------------------------------
// replitAuth mock — role is controlled per-test via the variable below
// ---------------------------------------------------------------------------
let currentUserRole = 'admin';
let currentPracticeId = 1;
let currentIsPlatformAdmin = false;

vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'test-admin-1' } };
    req.userPracticeId = currentPracticeId;
    req.userRole = currentUserRole;
    req.isPlatformAdmin = currentIsPlatformAdmin;
    next();
  },
  setupAuth: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Logger mock
// ---------------------------------------------------------------------------
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// ---------------------------------------------------------------------------
// Import router under test
// ---------------------------------------------------------------------------
import adminRouter from '../routes/admin';
import { triggerHardDeletionNow } from '../scheduler';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', adminRouter);
  return app;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Admin Routes (/api/admin)', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    currentUserRole = 'admin';
    currentPracticeId = 1;
    currentIsPlatformAdmin = false;
    app = buildApp();
  });

  // =========================================================================
  // Cache endpoints
  // =========================================================================

  describe('POST /api/admin/cache/clear', () => {
    it('should clear the cache and return stats for a platform admin', async () => {
      currentIsPlatformAdmin = true;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });

      const res = await request(app)
        .post('/api/admin/cache/clear')
        .expect(200);

      expect(res.body.message).toBe('Cache cleared successfully');
      expect(res.body.stats).toMatchObject({ backend: 'memory', memoryEntries: 42 });
      expect(mockCache.clear).toHaveBeenCalledOnce();
    });

    it('should return 403 when user is not admin', async () => {
      currentUserRole = 'therapist';
      app = buildApp();
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'therapist' });

      const res = await request(app)
        .post('/api/admin/cache/clear')
        .expect(403);

      expect(res.body.message).toMatch(/Admin role required/i);
      expect(mockCache.clear).not.toHaveBeenCalled();
    });

    it('should return 403 when user is billing role (cache clear is admin-only)', async () => {
      currentUserRole = 'billing';
      app = buildApp();
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'billing' });

      const res = await request(app)
        .post('/api/admin/cache/clear')
        .expect(403);

      expect(mockCache.clear).not.toHaveBeenCalled();
    });

    it('should return 500 when cache.clear throws', async () => {
      currentIsPlatformAdmin = true;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });
      mockCache.clear.mockRejectedValueOnce(new Error('Redis unavailable'));

      const res = await request(app)
        .post('/api/admin/cache/clear')
        .expect(500);

      expect(res.body.message).toBe('Failed to clear cache');
    });
  });

  describe('GET /api/admin/cache/stats', () => {
    it('should return cache stats for a platform admin', async () => {
      currentIsPlatformAdmin = true;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });

      const res = await request(app)
        .get('/api/admin/cache/stats')
        .expect(200);

      expect(res.body).toMatchObject({ backend: 'memory', memoryEntries: 42 });
      expect(mockCache.getStats).toHaveBeenCalledOnce();
    });

    it('should return 403 for non-admin users', async () => {
      currentUserRole = 'therapist';
      app = buildApp();
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'therapist' });

      const res = await request(app)
        .get('/api/admin/cache/stats')
        .expect(403);

      expect(res.body.message).toMatch(/Admin role required/i);
      expect(mockCache.getStats).not.toHaveBeenCalled();
    });

    it('should return 500 when getStats throws', async () => {
      currentIsPlatformAdmin = true;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });
      mockCache.getStats.mockImplementationOnce(() => { throw new Error('Stats error'); });

      const res = await request(app)
        .get('/api/admin/cache/stats')
        .expect(500);

      expect(res.body.message).toBe('Failed to fetch cache stats');
    });
  });

  // =========================================================================
  // Platform-wide operations
  // =========================================================================

  describe('platform-wide operations are for the platform admin only', () => {
    it('a practice admin is refused on the cache routes and the retention purge', async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });

      for (const [method, url] of [
        ['post', '/api/admin/cache/clear'],
        ['get', '/api/admin/cache/stats'],
        ['post', '/api/admin/hard-delete-expired'],
      ] as const) {
        const res = await (request(app) as any)[method](url);
        expect(res.status, url).toBe(403);
        expect(res.body.message, url).toMatch(/Platform administrator access required/i);
      }
      expect(mockCache.clear).not.toHaveBeenCalled();
      expect(mockCache.getStats).not.toHaveBeenCalled();
      expect(triggerHardDeletionNow).not.toHaveBeenCalled();
      expect(mockStorage.createAuditLog).not.toHaveBeenCalled();
    });

    it('a platform admin runs the retention purge', async () => {
      currentIsPlatformAdmin = true;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });

      const res = await request(app).post('/api/admin/hard-delete-expired').expect(200);

      expect(res.body.deletedCount).toBe(0);
      expect(triggerHardDeletionNow).toHaveBeenCalledOnce();
      expect(mockStorage.createAuditLog).toHaveBeenCalledOnce();
    });

    it('a platform admin without the admin role is still refused', async () => {
      currentIsPlatformAdmin = true;
      currentUserRole = 'billing';
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'billing' });

      await request(app).post('/api/admin/hard-delete-expired').expect(403);
      expect(triggerHardDeletionNow).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Payer integrations
  // =========================================================================

  describe('GET /api/admin/payer-integrations', () => {
    it('should return payer integrations list for admin', async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });
      mockStorage.getAllPayerCredentialsList.mockResolvedValue([
        { id: 1, payerName: 'stedi', status: 'healthy' },
      ]);

      const res = await request(app)
        .get('/api/admin/payer-integrations')
        .expect(200);

      expect(res.body).toHaveLength(1);
      expect(res.body[0].payerName).toBe('stedi');
    });

    it.each(['admin', 'billing'])("lists only the caller's own practice for %s, whatever practice the request names", async (role) => {
      currentUserRole = role;
      currentPracticeId = 7;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role });
      mockStorage.getAllPayerCredentialsList.mockResolvedValue([]);

      for (const query of ['', '?practiceId=1', '?practiceId=4']) {
        await request(app).get(`/api/admin/payer-integrations${query}`).expect(200);
      }

      expect(mockStorage.getAllPayerCredentialsList).toHaveBeenCalledTimes(3);
      for (const call of mockStorage.getAllPayerCredentialsList.mock.calls) expect(call).toEqual([7]);
    });

    it('never returns the stored secret', async () => {
      currentPracticeId = 7;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });
      mockStorage.getAllPayerCredentialsList.mockResolvedValue([
        {
          id: 3, practiceId: 7, payerIntegrationId: 2, credentialType: 'api_key', isActive: true, lastError: null,
          encryptedCredentials: 'ciphertext', credentialsIv: 'iv', credentialsTag: 'tag',
        },
      ]);

      const res = await request(app).get('/api/admin/payer-integrations').expect(200);

      expect(res.body).toEqual([
        { id: 3, practiceId: 7, payerIntegrationId: 2, credentialType: 'api_key', isActive: true, lastError: null },
      ]);
      expect(JSON.stringify(res.body)).not.toMatch(/ciphertext|credentialsIv|credentialsTag|encryptedCredentials/);
    });

    it('should return payer integrations list for billing role', async () => {
      currentUserRole = 'billing';
      app = buildApp();
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'billing' });
      mockStorage.getAllPayerCredentialsList.mockResolvedValue([]);

      const res = await request(app)
        .get('/api/admin/payer-integrations')
        .expect(200);

      expect(res.body).toEqual([]);
    });

    it('should return 403 for therapist role', async () => {
      currentUserRole = 'therapist';
      app = buildApp();
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'therapist' });

      const res = await request(app)
        .get('/api/admin/payer-integrations')
        .expect(403);

      expect(res.body.message).toMatch(/Admin or billing role required/i);
    });
  });

  describe('POST /api/admin/payer-integrations/:name/health-check', () => {
    it("looks up the caller's own practice, whatever practice the request names", async () => {
      currentPracticeId = 7;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });
      mockStorage.getPayerCredentials.mockResolvedValue(undefined);

      for (const query of ['', '?practiceId=1']) {
        await request(app).post(`/api/admin/payer-integrations/stedi/health-check${query}`).send({ practiceId: 1 }).expect(404);
      }

      expect(mockStorage.getPayerCredentials).toHaveBeenCalledTimes(2);
      for (const call of mockStorage.getPayerCredentials.mock.calls) expect(call).toEqual([7, 'stedi']);
      expect(mockStorage.updatePayerHealthStatus).not.toHaveBeenCalled();
    });
  });

  describe('an account that belongs to no practice', () => {
    it('is refused on the payer list and the health check, and nothing is looked up', async () => {
      currentPracticeId = undefined as any;
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });

      for (const res of [
        await request(app).get('/api/admin/payer-integrations?practiceId=1'),
        await request(app).post('/api/admin/payer-integrations/stedi/health-check?practiceId=1').send({ practiceId: 1 }),
      ]) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('NO_PRACTICE');
      }
      expect(mockStorage.getAllPayerCredentialsList).not.toHaveBeenCalled();
      expect(mockStorage.getPayerCredentials).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/admin/payer-credentials', () => {
    it('should save payer credentials for admin', async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'admin' });
      mockStorage.upsertPayerCredentials.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/admin/payer-credentials')
        .send({ payerName: 'stedi', apiKey: 'test_api_key_123' })
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(mockStorage.upsertPayerCredentials).toHaveBeenCalledWith(1, {
        payerName: 'stedi',
        apiKey: 'test_api_key_123',
      });
    });

    it('should return 403 for therapist role', async () => {
      currentUserRole = 'therapist';
      app = buildApp();
      mockStorage.getUser.mockResolvedValue({ id: 'test-admin-1', role: 'therapist' });

      const res = await request(app)
        .post('/api/admin/payer-credentials')
        .send({ payerName: 'stedi', apiKey: 'key' })
        .expect(403);

      expect(mockStorage.upsertPayerCredentials).not.toHaveBeenCalled();
    });
  });
});
