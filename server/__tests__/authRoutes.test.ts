/**
 * Tests for server/routes/auth.ts
 *
 * Covers:
 *  - GET  /api/auth/user
 *  - POST /api/invites
 *  - POST /api/demo-login
 *  - GET  /api/users   (admin-only)
 *  - POST /api/setup/make-admin
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

// ---------------------------------------------------------------------------
// Storage mock — use vi.hoisted so the object is available when vi.mock hoists
// ---------------------------------------------------------------------------
const mockStorage = vi.hoisted(() => ({
  getUser: vi.fn(),
  getAllUsers: vi.fn(),
  getUsersByPractice: vi.fn(),
  updateUserRole: vi.fn(),
  getInviteByEmail: vi.fn(),
  createInvite: vi.fn(),
  getInvitesByPractice: vi.fn(),
  getInviteByToken: vi.fn(),
  updateInviteStatus: vi.fn(),
  getAllPracticeIds: vi.fn(),
  getUserByEmail: vi.fn(),
  createUserWithPassword: vi.fn(),
  getTherapistsByPractice: vi.fn(),
  updateUser: vi.fn(),
  upsertUser: vi.fn(),
  updateUserMfa: vi.fn(),
  createAuditLog: vi.fn(),
  // Demo-login now resolves the isolated demo practice via ensureDemoPractice().
  getDemoPractice: vi.fn(),
  createPractice: vi.fn(),
  getPatients: vi.fn(),
  createPatient: vi.fn(),
  createAppointment: vi.fn(),
  createClaim: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: mockStorage }));

// demo-login dynamically imports the demo-practice provisioner (which pulls in
// the DB layer). Mock it so the auth route test stays DB-free; ensureDemoPractice
// is unit-tested separately in demoPractice.test.ts.
vi.mock('../services/demoPractice', () => ({
  ensureDemoPractice: vi.fn(async () => ({ id: 99, isDemo: true })),
}));

// ---------------------------------------------------------------------------
// Mocks for replitAuth (isAuthenticated)
// ---------------------------------------------------------------------------
let authenticatedUserId = 'admin-user-1';
let authenticatedUserRole = 'admin';
let authenticatedPlatformAdmin = false;

vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: authenticatedUserId } };
    req.userPracticeId = 1;
    req.userRole = authenticatedUserRole;
    req.isPlatformAdmin = authenticatedPlatformAdmin;
    next();
  },
  setupAuth: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock MFA and rate-limit middleware
// ---------------------------------------------------------------------------
vi.mock('../middleware/mfa-required', () => ({
  setMfaVerified: vi.fn(),
  clearMfaVerification: vi.fn(),
  isMfaSessionValid: vi.fn().mockReturnValue(true),
  getMfaSessionTimeRemaining: vi.fn().mockReturnValue(1_800_000),
  MFA_PROTECTED_ROUTES: [],
  MFA_CONFIG: { sessionTimeout: 1_800_000, sessionTimeoutMinutes: 30 },
}));

const demoLoginLimiterSpy = vi.hoisted(() => ({ fn: vi.fn((_req: any, _res: any, next: any) => next()) }));

vi.mock('../middleware/rate-limiter', () => ({
  demoLoginLimiter: (req: any, res: any, next: any) => demoLoginLimiterSpy.fn(req, res, next),
  authLimiter: (_req: any, _res: any, next: any) => next(),
  mfaChallengeLimiter: (_req: any, _res: any, next: any) => next(),
  passwordResetLimiter: (_req: any, _res: any, next: any) => next(),
  registrationLimiter: (_req: any, _res: any, next: any) => next(),
}));

// ---------------------------------------------------------------------------
// Mock logger
// ---------------------------------------------------------------------------
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// ---------------------------------------------------------------------------
// Mock passwordService (used by /demo-login)
// ---------------------------------------------------------------------------
vi.mock('../services/passwordService', async () => ({
  hashPassword: vi.fn().mockResolvedValue('hashed-pw'),
  verifyPassword: vi.fn().mockResolvedValue(true),
  validatePassword: vi.fn().mockReturnValue({ valid: true, errors: [] }),
  generateSecureToken: vi.fn().mockReturnValue('tok-abc'),
  isAccountLocked: vi.fn().mockReturnValue(false),
  shouldLockAccount: vi.fn().mockReturnValue(false),
  calculateLockoutExpiry: vi.fn().mockReturnValue(new Date()),
  calculateResetTokenExpiry: vi.fn().mockReturnValue(new Date()),
  calculateVerificationTokenExpiry: vi.fn().mockReturnValue(new Date()),
  isTokenExpired: vi.fn().mockReturnValue(false),
  getRemainingLockoutMinutes: vi.fn().mockReturnValue(30),
  PASSWORD_REQUIREMENTS: { lockoutDurationMs: 1_800_000, resetTokenExpiryMs: 3_600_000, verificationTokenExpiryMs: 86_400_000 },
}));

// ---------------------------------------------------------------------------
// Import router under test AFTER all mocks are declared
// ---------------------------------------------------------------------------
import authRouter from '../routes/auth';
import { hashBackupCode } from '../services/mfaService';
import { isMfaSessionValid } from '../middleware/mfa-required';

function buildApp(): Express {
  const app = express();
  app.use(express.json());

  // Minimal session / login stubs
  app.use((req: any, _res, next) => {
    req.session = req.session || {};
    req.isAuthenticated = () => true;
    req.login = (user: any, cb: (err: any) => void) => {
      req.user = user;
      cb(null);
    };
    req.logout = (cb: (err: any) => void) => cb(null);
    next();
  });

  app.use('/api', authRouter);
  return app;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('auth routes (server/routes/auth.ts)', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    authenticatedUserId = 'admin-user-1';
    authenticatedUserRole = 'admin';
    authenticatedPlatformAdmin = false;
    app = buildApp();
  });

  // ---- GET /api/auth/user ----

  describe('GET /api/auth/user', () => {
    it('should return the current authenticated user', async () => {
      mockStorage.getUser.mockResolvedValue({
        id: 'admin-user-1',
        email: 'admin@example.com',
        firstName: 'Admin',
        lastName: 'User',
        role: 'admin',
        practiceId: 1,
        mfaEnabled: true,
      });

      const res = await request(app)
        .get('/api/auth/user')
        .expect(200);

      expect(res.body.id).toBe('admin-user-1');
      expect(res.body.email).toBe('admin@example.com');
      expect(res.body.mfaRequired).toBe(false); // mfaEnabled = true → mfaRequired = false
    });

    it('should return mfaRequired=true when MFA is not enabled', async () => {
      mockStorage.getUser.mockResolvedValue({
        id: 'admin-user-1',
        email: 'admin@example.com',
        role: 'admin',
        mfaEnabled: false,
      });

      const res = await request(app)
        .get('/api/auth/user')
        .expect(200);

      expect(res.body.mfaRequired).toBe(true);
    });

    it('should return 404 when user record is not found', async () => {
      mockStorage.getUser.mockResolvedValue(undefined);

      const res = await request(app)
        .get('/api/auth/user')
        .expect(404);

      expect(res.body.message).toBe('User not found');
    });
  });

  // ---- GET /api/users (admin only) ----

  describe('GET /api/users', () => {
    it('should return the caller practice user list for admin', async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', role: 'admin' });
      mockStorage.getUsersByPractice.mockResolvedValue([
        { id: 'u1', email: 'a@example.com', firstName: 'Alice', lastName: 'A', role: 'therapist', createdAt: new Date(), passwordHash: 'x', practiceId: 1 },
        { id: 'u2', email: 'b@example.com', firstName: 'Bob', lastName: 'B', role: 'billing', createdAt: new Date(), passwordHash: 'y', practiceId: 1 },
      ]);

      const res = await request(app)
        .get('/api/users')
        .expect(200);

      expect(res.body).toHaveLength(2);
      expect(res.body[0].id).toBe('u1');
      // Passwords/hashes must not be exposed
      expect(res.body[0].passwordHash).toBeUndefined();
      // Tenant scope: only the caller's practice (req.userPracticeId = 1),
      // never the platform-wide list.
      expect(mockStorage.getUsersByPractice).toHaveBeenCalledWith(1);
      expect(mockStorage.getAllUsers).not.toHaveBeenCalled();
    });

    it('ignores a ?practiceId for another practice (admin is not a platform admin)', async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', role: 'admin' });
      mockStorage.getUsersByPractice.mockResolvedValue([]);

      await request(app).get('/api/users?practiceId=2').expect(200);

      expect(mockStorage.getUsersByPractice).toHaveBeenCalledWith(1);
    });

    it('should return 403 for non-admin users', async () => {
      authenticatedUserRole = 'therapist';
      app = buildApp();
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', role: 'therapist' });

      const res = await request(app)
        .get('/api/users')
        .expect(403);

      expect(res.body.message).toMatch(/Admin role required/i);
    });
  });

  // ---- PATCH /api/users/:id/role (tenant-scoped) ----

  describe('PATCH /api/users/:id/role', () => {
    beforeEach(() => {
      mockStorage.getUser.mockImplementation(async (id: string) => {
        if (id === 'admin-user-1') return { id, role: 'admin', practiceId: 1 };
        if (id === 'same-practice-user') return { id, role: 'therapist', practiceId: 1 };
        if (id === 'other-practice-user') return { id, role: 'therapist', practiceId: 2 };
        if (id === 'unassigned-user') return { id, role: 'therapist', practiceId: null };
        return undefined;
      });
      mockStorage.updateUserRole.mockImplementation(async (id: string, role: string) => ({
        id, email: `${id}@example.com`, firstName: 'X', lastName: 'Y', role,
      }));
    });

    it('changes the role of a user in the admin practice', async () => {
      const res = await request(app)
        .patch('/api/users/same-practice-user/role')
        .send({ role: 'billing' })
        .expect(200);
      expect(res.body.role).toBe('billing');
      expect(mockStorage.updateUserRole).toHaveBeenCalledWith('same-practice-user', 'billing');
    });

    it('refuses (404, not 403) a user in another practice and changes nothing', async () => {
      const res = await request(app)
        .patch('/api/users/other-practice-user/role')
        .send({ role: 'admin' })
        .expect(404);
      expect(res.body.message).toBe('User not found');
      expect(mockStorage.updateUserRole).not.toHaveBeenCalled();
    });

    it('refuses a user with no practice and an unknown id', async () => {
      await request(app).patch('/api/users/unassigned-user/role').send({ role: 'admin' }).expect(404);
      await request(app).patch('/api/users/nobody/role').send({ role: 'admin' }).expect(404);
      expect(mockStorage.updateUserRole).not.toHaveBeenCalled();
    });

    it('still rejects an invalid role before any lookup', async () => {
      await request(app).patch('/api/users/same-practice-user/role').send({ role: 'owner' }).expect(400);
      // isAdmin looks up the caller; the target is never fetched or changed.
      expect(mockStorage.getUser).not.toHaveBeenCalledWith('same-practice-user');
      expect(mockStorage.updateUserRole).not.toHaveBeenCalled();
    });
  });

  // ---- POST /api/invites ----

  describe('POST /api/invites', () => {
    beforeEach(() => {
      // Admin user setup
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', role: 'admin' });
    });

    it('should create an invite for a new email', async () => {
      mockStorage.getAllUsers.mockResolvedValue([]);
      mockStorage.getInviteByEmail.mockResolvedValue(null);
      mockStorage.createInvite.mockResolvedValue({
        id: 1,
        email: 'newtherapist@example.com',
        role: 'therapist',
        token: 'invite-token-xyz',
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        practiceId: 1,
      });

      const res = await request(app)
        .post('/api/invites')
        .send({ email: 'newtherapist@example.com', role: 'therapist', practiceId: 1 })
        .expect(200);

      expect(res.body.message).toBe('Invite created successfully');
      expect(res.body.invite.email).toBe('newtherapist@example.com');
      expect(res.body.invite.token).toBe('invite-token-xyz');
      expect(mockStorage.createInvite).toHaveBeenCalledOnce();
    });

    it('should return 400 when email is missing', async () => {
      const res = await request(app)
        .post('/api/invites')
        .send({ role: 'therapist', practiceId: 1 })
        .expect(400);

      expect(res.body.message).toBe('Email is required');
    });

    it('should return 400 for an invalid email format', async () => {
      const res = await request(app)
        .post('/api/invites')
        .send({ email: 'not-an-email', practiceId: 1 })
        .expect(400);

      expect(res.body.message).toBe('Please enter a valid email address');
    });

    it('falls back to the inviter practice when body practiceId is missing', async () => {
      // The onboarding wizard omits practiceId; the route must default to the
      // inviter's own practice (req.userPracticeId), never require the client
      // to know its id — and never fall back to a hardcoded practice.
      mockStorage.getAllUsers.mockResolvedValue([]);
      mockStorage.getInviteByEmail.mockResolvedValue(null);
      mockStorage.createInvite.mockResolvedValue({
        id: 2,
        email: 'valid@example.com',
        role: 'therapist',
        token: 'invite-token-fallback',
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        practiceId: 1,
      });

      await request(app)
        .post('/api/invites')
        .send({ email: 'valid@example.com' })
        .expect(200);

      expect(mockStorage.createInvite).toHaveBeenCalledWith(
        expect.objectContaining({ practiceId: 1 }),
      );
    });

    it('should return 400 when user with email already exists', async () => {
      mockStorage.getAllUsers.mockResolvedValue([
        { id: 'existing-1', email: 'taken@example.com', role: 'therapist' },
      ]);

      const res = await request(app)
        .post('/api/invites')
        .send({ email: 'taken@example.com', practiceId: 1 })
        .expect(400);

      expect(res.body.message).toBe('A user with this email already exists');
    });

    it('should return 400 when invite has already been sent to the email', async () => {
      mockStorage.getAllUsers.mockResolvedValue([]);
      mockStorage.getInviteByEmail.mockResolvedValue({
        id: 99,
        email: 'pending@example.com',
        status: 'pending',
        expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
      });

      const res = await request(app)
        .post('/api/invites')
        .send({ email: 'pending@example.com', practiceId: 1 })
        .expect(400);

      expect(res.body.code).toBe('invite_already_pending');
      // Names the expiry and points at the existing link instead of dead-ending.
      expect(res.body.message).toMatch(/already has an active invite/);
      expect(mockStorage.createInvite).not.toHaveBeenCalled();
    });

    /**
     * `status` only flips to 'expired' inside the accept route, which needs the
     * invitee to click a link that route then refuses — so a lapsed invite sits
     * at 'pending' forever. getInviteByEmail matches on 'pending' and there is
     * no revoke or resend route, so this used to block re-inviting that person
     * permanently. Jessann's invite lapsed 2026-08-05 and hit exactly this.
     */
    it('supersedes a LAPSED invite instead of dead-ending the re-invite', async () => {
      mockStorage.getAllUsers.mockResolvedValue([]);
      mockStorage.getInviteByEmail.mockResolvedValue({
        id: 99,
        email: 'lapsed@example.com',
        status: 'pending',
        expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      });
      mockStorage.createInvite.mockResolvedValue({
        id: 100,
        email: 'lapsed@example.com',
        role: 'billing',
        token: 'fresh-token',
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        practiceId: 1,
      });

      const res = await request(app)
        .post('/api/invites')
        .send({ email: 'lapsed@example.com', role: 'billing', practiceId: 1 })
        .expect(200);

      expect(res.body.invite.token).toBe('fresh-token');
      // The stale row is retired rather than left to block the next attempt.
      expect(mockStorage.updateInviteStatus).toHaveBeenCalledWith(99, 'expired');
      expect(mockStorage.createInvite).toHaveBeenCalledOnce();
    });

    it('should return 400 for invalid role value', async () => {
      const res = await request(app)
        .post('/api/invites')
        .send({ email: 'valid@example.com', role: 'superuser', practiceId: 1 })
        .expect(400);

      expect(res.body.message).toBe('Invalid role');
    });

    it('should return 403 for non-admin user trying to create invite', async () => {
      authenticatedUserRole = 'therapist';
      app = buildApp();
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', role: 'therapist' });

      const res = await request(app)
        .post('/api/invites')
        .send({ email: 'new@example.com', practiceId: 1 })
        .expect(403);

      expect(res.body.message).toMatch(/Admin role required/i);
    });
  });

  // ---- POST /api/demo-login ----

  describe('POST /api/demo-login', () => {
    beforeEach(() => {
      // The public demo login is off unless DEMO_LOGIN_ENABLED=true.
      process.env.DEMO_LOGIN_ENABLED = 'true';
      // ensureDemoPractice() resolves the isolated demo practice; return an
      // already-provisioned one so no create/seed happens in these tests.
      mockStorage.getDemoPractice.mockResolvedValue({ id: 99, isDemo: true });
      mockStorage.getPatients.mockResolvedValue([{ id: 1 }]);
    });
    afterEach(() => {
      delete process.env.DEMO_LOGIN_ENABLED;
    });

    it('passes through the demo sign-in limiter while the demo sign-in is on', async () => {
      demoLoginLimiterSpy.fn.mockClear();
      mockStorage.getUserByEmail.mockResolvedValue({
        id: 'demo-user-1', email: 'demo@therapybill.com', firstName: 'Demo', lastName: 'Admin', role: 'admin', practiceId: 99,
      });
      await request(app).post('/api/demo-login').send({ email: 'demo@therapybill.com' });
      expect(demoLoginLimiterSpy.fn).toHaveBeenCalledTimes(1);
    });

    it('does nothing further once the limiter refuses the request', async () => {
      demoLoginLimiterSpy.fn.mockImplementationOnce((_req: any, res: any) => {
        res.status(429).json({ message: 'Too many demo sign-ins. Please try again in 15 minutes.', error: 'RATE_LIMIT_EXCEEDED' });
      });
      mockStorage.getUserByEmail.mockClear();
      mockStorage.getDemoPractice.mockClear();
      const res = await request(app).post('/api/demo-login').send({ email: 'demo@therapybill.com' });
      expect(res.status).toBe(429);
      expect(res.body.error).toBe('RATE_LIMIT_EXCEEDED');
      expect(mockStorage.getDemoPractice).not.toHaveBeenCalled();
      expect(mockStorage.getUserByEmail).not.toHaveBeenCalled();
    });

    it('does not consult the limiter while the demo sign-in is off', async () => {
      delete process.env.DEMO_LOGIN_ENABLED;
      demoLoginLimiterSpy.fn.mockClear();
      expect((await request(app).post('/api/demo-login').send({})).status).toBe(404);
      expect(demoLoginLimiterSpy.fn).not.toHaveBeenCalled();
    });

    it('answers 404 and touches nothing when DEMO_LOGIN_ENABLED is not set (the default)', async () => {
      delete process.env.DEMO_LOGIN_ENABLED;
      const { ensureDemoPractice } = await import('../services/demoPractice');
      vi.mocked(ensureDemoPractice).mockClear();

      const res = await request(app).post('/api/demo-login').send({ email: 'demo@therapybill.com' });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'Not found' });
      expect(ensureDemoPractice).not.toHaveBeenCalled();
      expect(mockStorage.getUserByEmail).not.toHaveBeenCalled();
      expect(mockStorage.createUserWithPassword).not.toHaveBeenCalled();
    });

    it('answers 404 for any value other than true', async () => {
      process.env.DEMO_LOGIN_ENABLED = '1';
      expect((await request(app).post('/api/demo-login').send({})).status).toBe(404);
      process.env.DEMO_LOGIN_ENABLED = 'yes';
      expect((await request(app).post('/api/demo-login').send({})).status).toBe(404);
    });

    it('should log in an existing demo user', async () => {
      const existingDemo = {
        id: 'demo-user-1',
        email: 'demo@therapybill.com',
        firstName: 'Demo',
        lastName: 'Admin',
        role: 'admin',
        practiceId: 1,
      };
      mockStorage.getUserByEmail.mockResolvedValue(existingDemo);

      const res = await request(app)
        .post('/api/demo-login')
        .send({ email: 'demo@therapybill.com' })
        .expect(200);

      expect(res.body.message).toBe('Demo login successful');
      expect(res.body.user.email).toBe('demo@therapybill.com');
    });

    it('should create and log in a demo user that does not yet exist', async () => {
      const createdUser = {
        id: 'demo-new-1',
        email: 'demo@therapybill.com',
        firstName: 'Demo',
        lastName: 'Admin',
        role: 'admin',
        practiceId: 1,
      };

      mockStorage.getUserByEmail.mockResolvedValue(undefined);
      mockStorage.getAllPracticeIds.mockResolvedValue([1]);
      mockStorage.createUserWithPassword.mockResolvedValue(createdUser);

      const res = await request(app)
        .post('/api/demo-login')
        .send({ email: 'demo@therapybill.com' })
        .expect(200);

      expect(res.body.message).toBe('Demo login successful');
      expect(mockStorage.createUserWithPassword).toHaveBeenCalledOnce();
    });

    it('should return 400 for an unrecognised demo email', async () => {
      const res = await request(app)
        .post('/api/demo-login')
        .send({ email: 'hacker@evil.com' })
        .expect(400);

      expect(res.body.message).toBe('Invalid demo account');
    });

    it('should use default demo email when none is provided', async () => {
      const existingDemo = {
        id: 'demo-user-1',
        email: 'demo@therapybill.com',
        firstName: 'Demo',
        lastName: 'Admin',
        role: 'admin',
        practiceId: 1,
      };
      mockStorage.getUserByEmail.mockResolvedValue(existingDemo);

      const res = await request(app)
        .post('/api/demo-login')
        .send({}) // no email → defaults to demo@therapybill.com
        .expect(200);

      expect(res.body.message).toBe('Demo login successful');
    });

    it('should fix role if demo user has wrong role', async () => {
      const wrongRoleUser = {
        id: 'demo-user-1',
        email: 'demo@therapybill.com',
        firstName: 'Demo',
        lastName: 'Admin',
        role: 'therapist', // wrong – should be admin
        practiceId: 1,
      };
      const correctedUser = { ...wrongRoleUser, role: 'admin' };

      mockStorage.getUserByEmail
        .mockResolvedValueOnce(wrongRoleUser)
        .mockResolvedValueOnce(correctedUser);
      mockStorage.updateUserRole.mockResolvedValue(correctedUser);

      const res = await request(app)
        .post('/api/demo-login')
        .send({ email: 'demo@therapybill.com' })
        .expect(200);

      expect(mockStorage.updateUserRole).toHaveBeenCalledWith('demo-user-1', 'admin');
      expect(res.body.user.role).toBe('admin');
    });
  });

  // ---- POST /api/setup/make-admin ----

  describe('POST /api/setup/make-admin', () => {
    it('should promote current user to admin when no admin exists', async () => {
      mockStorage.getAllUsers.mockResolvedValue([
        { id: 'admin-user-1', email: 'me@example.com', role: 'therapist' },
      ]);
      mockStorage.updateUserRole.mockResolvedValue({
        id: 'admin-user-1',
        email: 'me@example.com',
        role: 'admin',
      });

      const res = await request(app)
        .post('/api/setup/make-admin')
        .expect(200);

      expect(res.body.message).toBe('You are now an admin!');
      expect(mockStorage.updateUserRole).toHaveBeenCalledWith('admin-user-1', 'admin');
    });

    it('should return 400 when an admin already exists', async () => {
      mockStorage.getAllUsers.mockResolvedValue([
        { id: 'other-admin', email: 'boss@example.com', role: 'admin' },
      ]);

      const res = await request(app)
        .post('/api/setup/make-admin')
        .expect(400);

      expect(res.body.message).toMatch(/admin already exists/i);
    });
  });

  // ---- MFA setup + backup codes ----

  describe('POST /api/mfa/setup', () => {
    it('persists HASHED backup codes and returns the raw codes once', async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', email: 'admin@example.com', role: 'admin' });
      mockStorage.updateUserMfa.mockResolvedValue({});

      const res = await request(app).post('/api/mfa/setup').expect(200);

      expect(res.body.uri).toBeTruthy();
      expect(Array.isArray(res.body.backupCodes)).toBe(true);
      expect(res.body.backupCodes).toHaveLength(10);

      // updateUserMfa must be called with the secret AND the hashed backup codes
      expect(mockStorage.updateUserMfa).toHaveBeenCalledOnce();
      const [, payload] = mockStorage.updateUserMfa.mock.calls[0];
      expect(payload.mfaSecret).toBeTruthy();
      expect(Array.isArray(payload.mfaBackupCodes)).toBe(true);
      expect(payload.mfaBackupCodes).toHaveLength(10);

      // The stored codes must be the SHA-256 hashes of the raw codes (never the raw values)
      expect(payload.mfaBackupCodes).not.toContain(res.body.backupCodes[0]);
      expect(payload.mfaBackupCodes).toEqual(res.body.backupCodes.map(hashBackupCode));
    });
  });

  describe('POST /api/mfa/challenge (backup code)', () => {
    it('accepts a valid backup code and consumes it (single-use)', async () => {
      const rawCodes = ['aaaa1111', 'bbbb2222', 'cccc3333'];
      const hashedCodes = rawCodes.map(hashBackupCode);
      mockStorage.getUser.mockResolvedValue({
        id: 'admin-user-1',
        role: 'admin',
        mfaEnabled: true,
        mfaSecret: 'JBSWY3DPEHPK3PXP',
        mfaBackupCodes: hashedCodes,
      });
      mockStorage.updateUserMfa.mockResolvedValue({});

      const res = await request(app)
        .post('/api/mfa/challenge')
        .send({ backupCode: 'bbbb2222' })
        .expect(200);

      expect(res.body.success).toBe(true);
      // the used code must be removed from the persisted set, leaving the other two
      expect(mockStorage.updateUserMfa).toHaveBeenCalledOnce();
      const [, payload] = mockStorage.updateUserMfa.mock.calls[0];
      expect(payload.mfaBackupCodes).toHaveLength(2);
      expect(payload.mfaBackupCodes).not.toContain(hashBackupCode('bbbb2222'));
      expect(payload.mfaBackupCodes).toContain(hashBackupCode('aaaa1111'));
    });

    it('rejects an invalid backup code without consuming anything', async () => {
      const hashedCodes = ['aaaa1111', 'bbbb2222'].map(hashBackupCode);
      mockStorage.getUser.mockResolvedValue({
        id: 'admin-user-1',
        role: 'admin',
        mfaEnabled: true,
        mfaSecret: 'JBSWY3DPEHPK3PXP',
        mfaBackupCodes: hashedCodes,
      });

      const res = await request(app)
        .post('/api/mfa/challenge')
        .send({ backupCode: 'wrongwrong' })
        .expect(400);

      expect(res.body.message).toMatch(/invalid backup code/i);
      expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    });
  });

  // ---- POST /api/users/:id/mfa/reset (admin account recovery) ----

  describe('POST /api/users/:id/mfa/reset', () => {
    const ADMIN = { id: 'admin-user-1', role: 'admin', practiceId: 1, email: 'admin@example.com' };
    const TARGET = { id: 'locked-user-9', role: 'billing', practiceId: 1, email: 'locked@example.com' };

    /** getUser resolves per-id: isAdmin looks up the admin, the route looks up both. */
    function stubUsers(target: any = TARGET, admin: any = ADMIN) {
      mockStorage.getUser.mockImplementation(async (id: string) => {
        if (id === admin.id) return admin;
        if (target && id === target.id) return target;
        return undefined;
      });
    }

    it('clears the target user\'s second factor and audits the reset', async () => {
      stubUsers();

      const res = await request(app)
        .post('/api/users/locked-user-9/mfa/reset')
        .send({ reason: 'phone clock drift' })
        .expect(200);

      expect(mockStorage.updateUserMfa).toHaveBeenCalledWith('locked-user-9', {
        mfaEnabled: false,
        mfaSecret: null,
        mfaBackupCodes: null,
      });
      expect(res.body.message).toMatch(/re-enroll/i);

      // The reset must land in the tamper-evident audit trail (HIPAA admin event).
      const audit = mockStorage.createAuditLog.mock.calls[0][0];
      expect(audit).toMatchObject({
        eventCategory: 'admin',
        eventType: 'mfa_reset',
        resourceId: 'locked-user-9',
        userId: 'admin-user-1',
        practiceId: 1,
      });
      expect(audit.details.reason).toBe('phone clock drift');
    });

    it('refuses when the acting admin has not passed MFA recently', async () => {
      vi.mocked(isMfaSessionValid).mockReturnValueOnce(false);
      stubUsers();

      const res = await request(app)
        .post('/api/users/locked-user-9/mfa/reset')
        .expect(403);

      expect(res.body.code).toBe('MFA_REVERIFICATION_REQUIRED');
      expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    });

    it('refuses to reset the caller\'s own MFA', async () => {
      stubUsers();

      const res = await request(app)
        .post('/api/users/admin-user-1/mfa/reset')
        .expect(400);

      expect(res.body.code).toBe('MFA_RESET_SELF');
      expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    });

    it('refuses to reset a user in another practice, without confirming they exist', async () => {
      stubUsers({ ...TARGET, practiceId: 2 });

      const res = await request(app)
        .post('/api/users/locked-user-9/mfa/reset')
        .expect(403);

      // Same wording as the 404 so the endpoint can't be used to probe for
      // account existence across tenants.
      expect(res.body.message).toBe('User not found');
      expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    });

    it('does not treat two null practiceIds as the same practice', async () => {
      stubUsers({ ...TARGET, practiceId: null }, { ...ADMIN, practiceId: null });

      await request(app)
        .post('/api/users/locked-user-9/mfa/reset')
        .expect(403);

      expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown user', async () => {
      stubUsers(null);

      await request(app)
        .post('/api/users/nobody/mfa/reset')
        .expect(404);

      expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    });

    it('returns 403 for non-admin callers', async () => {
      authenticatedUserRole = 'billing';
      app = buildApp();
      stubUsers(TARGET, { ...ADMIN, role: 'billing' });

      const res = await request(app)
        .post('/api/users/locked-user-9/mfa/reset')
        .expect(403);

      expect(res.body.message).toMatch(/Admin role required/i);
      expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// Role-gating audit additions (F16 + F17)
// ---------------------------------------------------------------------------
import logger from '../services/logger';

describe('role-gating audit — auth routes', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    authenticatedUserId = 'admin-user-1';
    authenticatedUserRole = 'admin';
    app = buildApp();
  });

  describe('POST /api/setup/make-admin (F16 — true bootstrap only)', () => {
    it('refuses when ANY admin exists anywhere (global check kept)', async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', practiceId: 1, role: 'therapist' });
      mockStorage.getAllUsers.mockResolvedValue([
        { id: 'other-admin', email: 'boss@elsewhere.com', role: 'admin', practiceId: 42 },
      ]);

      const res = await request(app).post('/api/setup/make-admin').expect(400);
      expect(res.body.message).toMatch(/admin already exists/i);
      expect(mockStorage.updateUserRole).not.toHaveBeenCalled();
    });

    it("refuses when the caller's own practice already has an admin", async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', practiceId: 1, role: 'therapist' });
      mockStorage.getAllUsers.mockResolvedValue([
        { id: 'practice-admin', email: 'owner@practice1.com', role: 'admin', practiceId: 1 },
      ]);

      const res = await request(app).post('/api/setup/make-admin').expect(400);
      expect(res.body.message).toMatch(/admin already exists/i);
      expect(mockStorage.updateUserRole).not.toHaveBeenCalled();
    });

    it('logs loudly when the bootstrap path is actually used', async () => {
      mockStorage.getUser.mockResolvedValue({ id: 'admin-user-1', practiceId: 1, role: 'therapist' });
      mockStorage.getAllUsers.mockResolvedValue([
        { id: 'admin-user-1', email: 'me@example.com', role: 'therapist', practiceId: 1 },
      ]);
      mockStorage.updateUserRole.mockResolvedValue({ id: 'admin-user-1', email: 'me@example.com', role: 'admin' });

      await request(app).post('/api/setup/make-admin').expect(200);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/make-admin/i),
        expect.objectContaining({ userId: 'admin-user-1' }),
      );
    });
  });

  describe('PATCH /api/therapists/:id (F17 — tenant scope on the admin branch)', () => {
    const TARGET_SAME = { id: 'ther-1', practiceId: 1, email: 't1@p1.com', firstName: 'T', lastName: 'One' };
    const TARGET_OTHER = { id: 'ther-9', practiceId: 2, email: 't9@p2.com', firstName: 'T', lastName: 'Nine' };

    it('refuses an admin editing a therapist in ANOTHER practice', async () => {
      mockStorage.getUser.mockResolvedValue(TARGET_OTHER);

      const res = await request(app)
        .patch('/api/therapists/ther-9')
        .send({ npiNumber: '1234567890' })
        .expect(403);

      expect(res.body.message).toMatch(/another practice/i);
      expect(mockStorage.updateUser).not.toHaveBeenCalled();
    });

    it('refuses a platform admin editing a therapist in another practice, like any other admin', async () => {
      authenticatedPlatformAdmin = true;
      mockStorage.getUser.mockResolvedValue(TARGET_OTHER);

      await request(app)
        .patch('/api/therapists/ther-9')
        .send({ npiNumber: '1234567890' })
        .expect(403);

      expect(mockStorage.updateUser).not.toHaveBeenCalled();
    });

    it('404s rather than updating when the target does not exist', async () => {
      mockStorage.getUser.mockResolvedValue(undefined);

      await request(app)
        .patch('/api/therapists/ghost')
        .send({ npiNumber: '1234567890' })
        .expect(404);

      expect(mockStorage.updateUser).not.toHaveBeenCalled();
    });

    it('lets an admin edit a therapist in their OWN practice', async () => {
      mockStorage.getUser.mockResolvedValue(TARGET_SAME);
      mockStorage.updateUser.mockResolvedValue({ ...TARGET_SAME, npiNumber: '1234567890' });

      const res = await request(app)
        .patch('/api/therapists/ther-1')
        .send({ npiNumber: '1234567890' })
        .expect(200);

      expect(res.body.npiNumber).toBe('1234567890');
      expect(mockStorage.updateUser).toHaveBeenCalledWith('ther-1', expect.objectContaining({ npiNumber: '1234567890' }));
    });

    it('still lets a therapist edit their own profile (no admin needed)', async () => {
      authenticatedUserId = 'ther-1';
      authenticatedUserRole = 'therapist';
      app = buildApp();
      mockStorage.updateUser.mockResolvedValue({ ...TARGET_SAME, credentials: 'OTR/L' });

      await request(app)
        .patch('/api/therapists/ther-1')
        .send({ credentials: 'OTR/L' })
        .expect(200);

      expect(mockStorage.updateUser).toHaveBeenCalledWith('ther-1', expect.objectContaining({ credentials: 'OTR/L' }));
    });
  });
});

// ---------------------------------------------------------------------------
// POST /api/mfa/disable — self-service disable needs re-authentication
// (therapybill-qa #2). Mirrors the guard tests on /users/:id/mfa/reset: a
// session cookie alone must never be enough to strip a second factor.
// ---------------------------------------------------------------------------
import * as OTPAuth from 'otpauth';
import { generateSecret } from '../services/mfaService';
import { verifyPassword } from '../services/passwordService';
import { clearMfaVerification } from '../middleware/mfa-required';

describe('POST /api/mfa/disable (re-authentication required)', () => {
  let app: Express;
  const SECRET = generateSecret('admin@example.com').secret;
  const ADMIN = {
    id: 'admin-user-1',
    role: 'admin',
    practiceId: 1,
    email: 'admin@example.com',
    passwordHash: 'argon2-hash',
    mfaEnabled: true,
    mfaSecret: SECRET,
  };
  const currentCode = (secret: string) =>
    new OTPAuth.TOTP({ issuer: 'TherapyBill', algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) }).generate();

  beforeEach(() => {
    vi.clearAllMocks();
    authenticatedUserId = 'admin-user-1';
    authenticatedUserRole = 'admin';
    app = buildApp();
    mockStorage.getUser.mockResolvedValue(ADMIN);
  });

  it('refuses a bare POST (no password, no code) and changes nothing', async () => {
    const res = await request(app).post('/api/mfa/disable').send({}).expect(401);

    expect(res.body.code).toBe('MFA_REAUTH_REQUIRED');
    expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    expect(clearMfaVerification).not.toHaveBeenCalled();
  });

  it('refuses a wrong password and audits the failed attempt', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(false);

    const res = await request(app).post('/api/mfa/disable').send({ password: 'not-it' }).expect(401);

    expect(res.body.code).toBe('MFA_REAUTH_FAILED');
    expect(verifyPassword).toHaveBeenCalledWith('not-it', 'argon2-hash');
    expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
    const audit = mockStorage.createAuditLog.mock.calls[0][0];
    expect(audit).toMatchObject({ eventType: 'mfa_disable_self', resourceId: 'admin-user-1', success: false });
  });

  it('refuses a wrong authenticator code', async () => {
    const otherSecret = generateSecret('someone@example.com').secret;

    const res = await request(app).post('/api/mfa/disable').send({ token: currentCode(otherSecret) }).expect(401);

    expect(res.body.code).toBe('MFA_REAUTH_FAILED');
    expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
  });

  it('refuses a password on an account that has none (SSO) without consulting the hasher', async () => {
    mockStorage.getUser.mockResolvedValue({ ...ADMIN, passwordHash: null });

    const res = await request(app).post('/api/mfa/disable').send({ password: 'anything' }).expect(401);

    expect(res.body.code).toBe('MFA_REAUTH_FAILED');
    expect(verifyPassword).not.toHaveBeenCalled();
    expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
  });

  it('disables after a correct password, clears the MFA session and audits it', async () => {
    const res = await request(app).post('/api/mfa/disable').send({ password: 'correct horse' }).expect(200);

    expect(res.body.success).toBe(true);
    expect(verifyPassword).toHaveBeenCalledWith('correct horse', 'argon2-hash');
    expect(mockStorage.updateUserMfa).toHaveBeenCalledWith('admin-user-1', {
      mfaEnabled: false,
      mfaSecret: null,
      mfaBackupCodes: null,
    });
    expect(clearMfaVerification).toHaveBeenCalled();
    const audit = mockStorage.createAuditLog.mock.calls[0][0];
    expect(audit).toMatchObject({
      eventCategory: 'admin',
      eventType: 'mfa_disable_self',
      resourceId: 'admin-user-1',
      userId: 'admin-user-1',
      practiceId: 1,
      success: true,
    });
    expect(audit.details.reauthMethod).toBe('password');
  });

  it('disables after a current authenticator code, so SSO admins without a password are not locked out', async () => {
    mockStorage.getUser.mockResolvedValue({ ...ADMIN, passwordHash: null });

    const res = await request(app).post('/api/mfa/disable').send({ token: currentCode(SECRET) }).expect(200);

    expect(res.body.success).toBe(true);
    expect(verifyPassword).not.toHaveBeenCalled();
    expect(mockStorage.updateUserMfa).toHaveBeenCalledWith('admin-user-1', {
      mfaEnabled: false,
      mfaSecret: null,
      mfaBackupCodes: null,
    });
    expect(mockStorage.createAuditLog.mock.calls[0][0].details.reauthMethod).toBe('totp');
  });

  it('still refuses non-admins, before any credential is examined', async () => {
    authenticatedUserRole = 'billing';
    app = buildApp();
    mockStorage.getUser.mockResolvedValue({ ...ADMIN, role: 'billing' });

    const res = await request(app).post('/api/mfa/disable').send({ password: 'correct horse' }).expect(403);

    expect(res.body.code).toBe('MFA_DISABLE_FORBIDDEN');
    expect(verifyPassword).not.toHaveBeenCalled();
    expect(mockStorage.updateUserMfa).not.toHaveBeenCalled();
  });
});
