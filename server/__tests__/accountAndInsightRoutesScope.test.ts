/**
 * Practice scope on the staff invite routes (routes/auth.ts) and the AI
 * insights routes (routes/ai-insights.ts):
 *
 *   POST /api/invites                 an invite is created only in the
 *                                     inviter's own practice
 *   POST /api/invites/:token/accept   an invite is accepted only by the
 *                                     account it was addressed to, in the
 *                                     invite's practice
 *   /api/ai-insights/*                act in the caller's own practice only
 *   GET /api/therapists/:id/signature the caller's own record, or a colleague
 *                                     in the caller's own practice
 *
 * The same rule holds for every caller, platform admin included.
 *
 * MOCKED here so this runs under plain `npm test`: storage, the database
 * handle, the insight generation service (so no model is ever called), the
 * logger, the MFA and rate-limit middleware, and isAuthenticated -- the
 * stand-in sets the same request shape the real one leaves behind
 * (req.user.claims.sub plus userPracticeId / userRole / isPlatformAdmin). The
 * admin guard in routes/auth.ts still runs against the mocked storage.getUser.
 * What the database holds afterwards is checked in
 * accountAndInsightRoutesScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage, mockInsights } = vi.hoisted(() => {
  const names = [
    'getUser', 'getAllUsers', 'getInviteByEmail', 'createInvite', 'getInvitesByPractice', 'getInviteByToken',
    'updateInviteStatus', 'updateUserRole',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  const mockInsights = { generateInsights: vi.fn(), getRecommendationsForClaim: vi.fn() };
  return { mockStorage, mockInsights };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../services/aiLearningService', () => mockInsights);
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../middleware/mfa-required', () => ({
  setMfaVerified: vi.fn(),
  clearMfaVerification: vi.fn(),
  isMfaSessionValid: vi.fn().mockReturnValue(true),
  getMfaSessionTimeRemaining: vi.fn().mockReturnValue(1_800_000),
  MFA_PROTECTED_ROUTES: [],
  MFA_CONFIG: { sessionTimeout: 1_800_000, sessionTimeoutMinutes: 30 },
}));
vi.mock('../middleware/rate-limiter', () => ({
  authLimiter: (_req: any, _res: any, next: any) => next(),
  mfaChallengeLimiter: (_req: any, _res: any, next: any) => next(),
}));

let caller: { sub: string; practiceId?: number; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
  setupAuth: vi.fn(),
}));

import authRouter from '../routes/auth';
import aiInsightsRouter from '../routes/ai-insights';

const PRACTICE_A = 11;
const PRACTICE_B = 22;

const users: Record<string, any> = {
  'admin-a': { id: 'admin-a', email: 'admin-a@synthetic.test', practiceId: PRACTICE_A, role: 'admin' },
  'therapist-a': { id: 'therapist-a', email: 'therapist-a@synthetic.test', practiceId: PRACTICE_A, role: 'therapist' },
  'admin-b': { id: 'admin-b', email: 'admin-b@synthetic.test', practiceId: PRACTICE_B, role: 'admin' },
  'therapist-b': { id: 'therapist-b', email: 'therapist-b@synthetic.test', practiceId: PRACTICE_B, role: 'therapist' },
  'platform': { id: 'platform', email: 'platform-admin@synthetic.test', practiceId: PRACTICE_B, role: 'admin' },
  'no-practice': { id: 'no-practice', email: 'no-practice@synthetic.test', practiceId: null, role: 'admin' },
};
const as = (sub: string, isPlatformAdmin = false) => {
  const u = users[sub];
  caller = { sub, practiceId: u.practiceId ?? undefined, role: u.role, isPlatformAdmin };
};

const FUTURE = new Date(Date.now() + 86_400_000);
const PAST = new Date(Date.now() - 86_400_000);
function invite(overrides: Record<string, any> = {}) {
  return {
    id: 501, practiceId: PRACTICE_A, email: 'therapist-a@synthetic.test', role: 'admin', token: 'tok-synthetic',
    invitedById: 'admin-a', status: 'pending', expiresAt: FUTURE, ...overrides,
  };
}

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', authRouter);
  app.use('/api/ai-insights', aiInsightsRouter);
  return app;
}

const createInvite = (app: Express, body: any) => request(app).post('/api/invites').send(body);
const accept = (app: Express, token = 'tok-synthetic') => request(app).post(`/api/invites/${token}/accept`).send({});
const NEW_INVITE = { email: 'new-person@synthetic.test', role: 'admin' };

function expectNoInviteWritten() {
  expect(mockStorage.createInvite).not.toHaveBeenCalled();
  expect(mockStorage.getAllUsers).not.toHaveBeenCalled();
  expect(mockStorage.getInviteByEmail).not.toHaveBeenCalled();
}
function expectNothingAccepted() {
  expect(mockStorage.updateUserRole).not.toHaveBeenCalled();
  expect(mockStorage.updateInviteStatus).not.toHaveBeenCalled();
}

describe('invite and insight routes: practice scope', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStorage.getUser.mockImplementation(async (id: string) => users[id]);
    mockStorage.getAllUsers.mockResolvedValue(Object.values(users));
    mockStorage.getInviteByEmail.mockResolvedValue(undefined);
    mockStorage.createInvite.mockImplementation(async (data: any) => ({ id: 601, ...data }));
    mockStorage.getInviteByToken.mockResolvedValue(invite());
    mockStorage.updateUserRole.mockResolvedValue(undefined);
    mockStorage.updateInviteStatus.mockResolvedValue(undefined);
    mockInsights.generateInsights.mockResolvedValue({ generated: 0, openAiAvailable: false });
    app = buildApp();
  });

  describe('POST /api/invites', () => {
    it('is refused when the request names another practice, and nothing is created', async () => {
      as('admin-a');
      for (const practiceId of [PRACTICE_B, String(PRACTICE_B), 'abc', 0, -1, 1.5, [PRACTICE_A], { id: PRACTICE_A }]) {
        const res = await createInvite(app, { ...NEW_INVITE, practiceId });
        expect(res.status, JSON.stringify(practiceId)).toBe(403);
        expect(res.body).not.toHaveProperty('invite');
      }
      expectNoInviteWritten();
    });

    it('is refused in the other direction and for a therapist-role invite alike', async () => {
      as('admin-b');
      expect((await createInvite(app, { ...NEW_INVITE, practiceId: PRACTICE_A })).status).toBe(403);
      expect((await createInvite(app, { email: 'new-person@synthetic.test', role: 'therapist', practiceId: PRACTICE_A })).status).toBe(403);
      expectNoInviteWritten();
    });

    it('a platform admin is held to their own practice like any other admin', async () => {
      as('platform', true);
      expect((await createInvite(app, { ...NEW_INVITE, practiceId: PRACTICE_A })).status).toBe(403);
      expectNoInviteWritten();
      const own = await createInvite(app, NEW_INVITE);
      expect(own.status).toBe(200);
      expect(mockStorage.createInvite.mock.calls[0][0]).toMatchObject({ practiceId: PRACTICE_B });
    });

    it('an admin who belongs to no practice creates nothing, whether or not a practice is named', async () => {
      as('no-practice');
      expect((await createInvite(app, { ...NEW_INVITE, practiceId: PRACTICE_A })).status).toBe(403);
      expect((await createInvite(app, { ...NEW_INVITE, practiceId: 1 })).status).toBe(403);
      expect((await createInvite(app, NEW_INVITE)).status).toBe(400);
      expect(mockStorage.createInvite).not.toHaveBeenCalled();
    });

    it("creates the invite in the inviter's own practice when the practice is omitted or is their own", async () => {
      as('admin-a');
      for (const body of [NEW_INVITE, { ...NEW_INVITE, practiceId: PRACTICE_A }, { ...NEW_INVITE, practiceId: String(PRACTICE_A) }, { ...NEW_INVITE, practiceId: null }]) {
        mockStorage.createInvite.mockClear();
        const res = await createInvite(app, body);
        expect(res.status, JSON.stringify(body)).toBe(200);
        expect(mockStorage.createInvite.mock.calls[0][0]).toMatchObject({ practiceId: PRACTICE_A, invitedById: 'admin-a', role: 'admin' });
      }
    });

    it('a non-admin is refused before anything else', async () => {
      as('therapist-a');
      expect((await createInvite(app, NEW_INVITE)).status).toBe(403);
      expectNoInviteWritten();
    });
  });

  describe('POST /api/invites/:token/accept', () => {
    it("is refused for an account in another practice, and neither the role nor the invite changes", async () => {
      // An invite of practice A, addressed to someone else, presented by a
      // signed-in user of practice B.
      as('therapist-b');
      const res = await accept(app);
      expect(res.status).toBe(403);
      expect(res.body).not.toHaveProperty('role');
      expectNothingAccepted();
    });

    it('is refused when the address matches but the account is in another practice', async () => {
      mockStorage.getInviteByToken.mockResolvedValue(invite({ email: 'therapist-b@synthetic.test' }));
      as('therapist-b');
      expect((await accept(app)).status).toBe(403);
      expectNothingAccepted();
    });

    it('is refused when the practice matches but the invite was addressed to someone else', async () => {
      mockStorage.getInviteByToken.mockResolvedValue(invite({ email: 'someone-else@synthetic.test' }));
      as('therapist-a');
      expect((await accept(app)).status).toBe(403);
      expectNothingAccepted();
    });

    it('is refused for an account that belongs to no practice, and for a platform admin', async () => {
      mockStorage.getInviteByToken.mockResolvedValue(invite({ email: 'no-practice@synthetic.test' }));
      as('no-practice');
      expect((await accept(app)).status).toBe(403);
      mockStorage.getInviteByToken.mockResolvedValue(invite());
      as('platform', true);
      expect((await accept(app)).status).toBe(403);
      expectNothingAccepted();
    });

    it('a refused request learns nothing about the invite and does not expire it', async () => {
      as('therapist-b');
      const pending = await accept(app);
      mockStorage.getInviteByToken.mockResolvedValue(invite({ status: 'accepted' }));
      const used = await accept(app);
      mockStorage.getInviteByToken.mockResolvedValue(invite({ expiresAt: PAST }));
      const expired = await accept(app);
      expect([pending.status, used.status, expired.status]).toEqual([403, 403, 403]);
      expect(used.body).toEqual(pending.body);
      expect(expired.body).toEqual(pending.body);
      expectNothingAccepted();
    });

    it('is accepted by the account it was addressed to, in the invite’s practice', async () => {
      mockStorage.getInviteByToken.mockResolvedValue(invite({ email: '  Therapist-A@Synthetic.Test ', role: 'billing' }));
      as('therapist-a');
      const res = await accept(app);
      expect(res.status).toBe(200);
      expect(res.body.role).toBe('billing');
      expect(mockStorage.updateUserRole).toHaveBeenCalledWith('therapist-a', 'billing');
      expect(mockStorage.updateInviteStatus).toHaveBeenCalledWith(501, 'accepted', expect.any(Date));
    });

    it('the addressed account still gets the used and expired answers', async () => {
      as('therapist-a');
      mockStorage.getInviteByToken.mockResolvedValue(invite({ status: 'accepted' }));
      expect((await accept(app)).status).toBe(400);
      mockStorage.getInviteByToken.mockResolvedValue(invite({ expiresAt: PAST }));
      expect((await accept(app)).status).toBe(400);
      expect(mockStorage.updateUserRole).not.toHaveBeenCalled();
      expect(mockStorage.updateInviteStatus).toHaveBeenCalledWith(501, 'expired');
    });

    it('an unknown token is answered as not found', async () => {
      mockStorage.getInviteByToken.mockResolvedValue(undefined);
      as('therapist-a');
      expect((await accept(app, 'no-such-token')).status).toBe(404);
      expectNothingAccepted();
    });
  });

  describe('GET /api/therapists/:id/signature', () => {
    const signed: Record<string, any> = {
      'therapist-a': { ...users['therapist-a'], firstName: 'Syn', lastName: 'Therapist A', credentials: 'SYN-CRED-A', digitalSignature: 'SYN-SIGNATURE-A' },
      'therapist-b': { ...users['therapist-b'], firstName: 'Syn', lastName: 'Therapist B', credentials: 'SYN-CRED-B', digitalSignature: 'SYN-SIGNATURE-B' },
      'unattached': { id: 'unattached', email: 'unattached@synthetic.test', practiceId: null, role: 'therapist', firstName: 'Syn', lastName: 'Unattached', digitalSignature: 'SYN-SIGNATURE-U' },
    };
    const read = (id: string) => request(app).get(`/api/therapists/${id}/signature?practiceId=${PRACTICE_A}`);

    beforeEach(() => {
      mockStorage.getUser.mockImplementation(async (id: string) => signed[id] ?? users[id]);
    });

    it('returns the caller their own record', async () => {
      as('therapist-a');
      const res = await read('therapist-a');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ signature: 'SYN-SIGNATURE-A', name: 'Syn Therapist A', credentials: 'SYN-CRED-A' });
    });

    it('returns a colleague in the same practice', async () => {
      as('admin-a');
      const res = await read('therapist-a');
      expect(res.status).toBe(200);
      expect(res.body.signature).toBe('SYN-SIGNATURE-A');
    });

    it.each([
      ['an admin of another practice', 'admin-b', false],
      ['a therapist of another practice', 'therapist-b', false],
      ['the platform admin', 'platform', true],
      ['an account with no practice', 'no-practice', false],
    ])('answers %s exactly as it answers an id that does not exist', async (_label, sub, isPlatformAdmin) => {
      as(sub, isPlatformAdmin);
      const missing = await read('no-such-user');
      expect(missing.status).toBe(404);

      for (const target of ['therapist-a', 'unattached']) {
        const res = await read(target);
        expect(res.status, target).toBe(404);
        expect(res.body, target).toEqual(missing.body);
        expect(JSON.stringify(res.body), target).not.toMatch(/SYN-SIGNATURE|SYN-CRED|Therapist A|Unattached/);
      }
    });

    it('a colleague without a saved signature is still a normal answer', async () => {
      as('therapist-a');
      const res = await read('admin-a');
      expect(res.status).toBe(200);
      expect(res.body.signature).toBeNull();
    });
  });

  describe('/api/ai-insights', () => {
    it('generation runs for the caller’s own practice, whatever practice the request names', async () => {
      for (const [sub, platform, own] of [
        ['admin-b', false, PRACTICE_B], ['admin-a', false, PRACTICE_A], ['therapist-b', false, PRACTICE_B], ['platform', true, PRACTICE_B],
      ] as Array<[string, boolean, number]>) {
        mockInsights.generateInsights.mockClear();
        as(sub, platform);
        const other = own === PRACTICE_A ? PRACTICE_B : PRACTICE_A;
        const res = await request(app).post(`/api/ai-insights/generate?practiceId=${other}`).send({ practiceId: other });
        expect(res.status, sub).toBe(200);
        expect(mockInsights.generateInsights.mock.calls, sub).toEqual([[own]]);
      }
    });

    it('a caller who belongs to no practice is refused on every route and nothing runs', async () => {
      as('no-practice');
      for (const q of ['', '?practiceId=1', `?practiceId=${PRACTICE_A}`]) {
        expect((await request(app).get(`/api/ai-insights${q}`)).status, q).toBe(403);
        expect((await request(app).get(`/api/ai-insights/dashboard${q}`)).status, q).toBe(403);
        expect((await request(app).get(`/api/ai-insights/historical-outcomes${q}`)).status, q).toBe(403);
        expect((await request(app).post(`/api/ai-insights/generate${q}`)).status, q).toBe(403);
        expect((await request(app).delete(`/api/ai-insights/7${q}`)).status, q).toBe(403);
      }
      expect(mockInsights.generateInsights).not.toHaveBeenCalled();
    });
  });
});
