import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

// ---------------------------------------------------------------------------
// Mock storage — use vi.hoisted so the object is available when vi.mock hoists
// ---------------------------------------------------------------------------
const mockStorage = vi.hoisted(() => ({
  getUserByEmail: vi.fn(),
  getUser: vi.fn(),
  getSsoConfigByPractice: vi.fn(),
  incrementFailedLoginAttempts: vi.fn(),
  setLockout: vi.fn(),
  resetFailedLoginAttempts: vi.fn(),
  updateLastLoginAt: vi.fn(),
  createUserWithPassword: vi.fn(),
  createPractice: vi.fn(),
  getUserByPasswordResetToken: vi.fn(),
  clearPasswordResetToken: vi.fn(),
  updatePasswordHash: vi.fn(),
  clearAllUserSessions: vi.fn(),
  getUserByEmailVerificationToken: vi.fn(),
  verifyEmail: vi.fn(),
  setEmailVerificationToken: vi.fn(),
  setPasswordResetToken: vi.fn(),
  getInviteByToken: vi.fn(),
  updateInviteStatus: vi.fn(),
  updateUserMfa: vi.fn(),
  createAuditLog: vi.fn(),
}));

vi.mock('../storage', () => ({ storage: mockStorage }));

// ---------------------------------------------------------------------------
// Mock email services (avoid real sends)
// ---------------------------------------------------------------------------
vi.mock('../email', () => ({
  sendPasswordResetEmail: vi.fn().mockResolvedValue(undefined),
  sendEmailVerificationEmail: vi.fn().mockResolvedValue(undefined),
  sendSecurityAlertEmail: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/emailService', () => ({
  sendEmail: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('../services/emailTemplates', () => ({
  passwordReset: vi.fn().mockReturnValue({
    subject: 'Reset your password',
    html: '<p>Reset link</p>',
    text: 'Reset link',
  }),
}));

// ---------------------------------------------------------------------------
// Mock rate limiters (pass-through)
// ---------------------------------------------------------------------------
vi.mock('../middleware/rate-limiter', () => ({
  authLimiter: (_req: any, _res: any, next: any) => next(),
  passwordResetLimiter: (_req: any, _res: any, next: any) => next(),
  registrationLimiter: (_req: any, _res: any, next: any) => next(),
  incrementGlobalFailedAuth: vi.fn().mockResolvedValue(undefined),
}));

// ---------------------------------------------------------------------------
// Mock logger
// ---------------------------------------------------------------------------
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// ---------------------------------------------------------------------------
// Mock passwordService
// ---------------------------------------------------------------------------
vi.mock('../services/passwordService', () => ({
  validatePassword: vi.fn().mockReturnValue({ valid: true, errors: [] }),
  hashPassword: vi.fn().mockResolvedValue('hashed-password'),
  verifyPassword: vi.fn().mockResolvedValue(true),
  generateSecureToken: vi.fn().mockReturnValue('secure-token-abc'),
  isAccountLocked: vi.fn().mockReturnValue(false),
  shouldLockAccount: vi.fn().mockReturnValue(false),
  calculateLockoutExpiry: vi.fn().mockReturnValue(new Date(Date.now() + 30 * 60 * 1000)),
  calculateResetTokenExpiry: vi.fn().mockReturnValue(new Date(Date.now() + 60 * 60 * 1000)),
  calculateVerificationTokenExpiry: vi.fn().mockReturnValue(new Date(Date.now() + 24 * 60 * 60 * 1000)),
  isTokenExpired: vi.fn().mockReturnValue(false),
  getRemainingLockoutMinutes: vi.fn().mockReturnValue(25),
  PASSWORD_REQUIREMENTS: {
    lockoutDurationMs: 30 * 60 * 1000,
    resetTokenExpiryMs: 60 * 60 * 1000,
    verificationTokenExpiryMs: 24 * 60 * 60 * 1000,
  },
}));

// ---------------------------------------------------------------------------
// Build a minimal Express app with the localAuth router mounted at /api/auth
// We need passport, session, etc. to work so we wire them up with test stubs.
// ---------------------------------------------------------------------------

// Passport stubs
vi.mock('passport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('passport')>();
  return {
    default: {
      ...actual,
      use: vi.fn(),
      authenticate: vi.fn(),
      initialize: () => (_req: any, _res: any, next: any) => next(),
      session: () => (_req: any, _res: any, next: any) => next(),
      serializeUser: vi.fn(),
      deserializeUser: vi.fn(),
    },
  };
});

import passport from 'passport';
import localAuthRouter from '../routes/localAuth';

function buildApp(): Express {
  const app = express();
  app.use(express.json());

  // Minimal session-like middleware so req.session and req.login are available
  app.use((req: any, _res, next) => {
    req.session = req.session || {};
    req.session.regenerate = (cb: (err: any) => void) => cb(null);
    req.session.destroy = (cb: (err: any) => void) => cb(null);
    req.isAuthenticated = () => false;
    req.login = (user: any, cb: (err: any) => void) => {
      req.user = user;
      cb(null);
    };
    req.logout = (cb: (err: any) => void) => {
      req.user = undefined;
      cb(null);
    };
    next();
  });

  app.use('/api/auth', localAuthRouter);
  return app;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('localAuth Routes (/api/auth)', () => {
  let app: Express;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Restore default implementations that clearAllMocks() removes
    const ps = await import('../services/passwordService');
    (ps.validatePassword as any).mockReturnValue({ valid: true, errors: [] });
    (ps.hashPassword as any).mockResolvedValue('hashed-password');
    (ps.verifyPassword as any).mockResolvedValue(true);
    (ps.generateSecureToken as any).mockReturnValue('secure-token-abc');
    (ps.isAccountLocked as any).mockReturnValue(false);
    (ps.shouldLockAccount as any).mockReturnValue(false);
    (ps.isTokenExpired as any).mockReturnValue(false);
    (ps.getRemainingLockoutMinutes as any).mockReturnValue(25);
    app = buildApp();
  });

  // ---- POST /api/auth/register ----

  describe('POST /api/auth/register', () => {
    // These cases register without an invite, which is self-service sign-up:
    // run them with the switch on. The switch itself is covered below.
    beforeEach(() => { process.env.SELF_SIGNUP_ENABLED = 'true'; });
    afterEach(() => { delete process.env.SELF_SIGNUP_ENABLED; });

    it('should return 400 when email is missing', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ password: 'SecurePass1!' })
        .expect(400);

      expect(res.body.message).toBe('Email and password are required');
    });

    it('should return 400 when password is missing', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com' })
        .expect(400);

      expect(res.body.message).toBe('Email and password are required');
    });

    it('should return 400 when email is already taken', async () => {
      const { validatePassword } = await import('../services/passwordService');
      (validatePassword as any).mockReturnValue({ valid: true, errors: [] });
      mockStorage.getUserByEmail.mockResolvedValue({
        id: 'existing-user',
        email: 'taken@example.com',
      });

      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'taken@example.com', password: 'SecurePass1!' })
        .expect(400);

      expect(res.body.message).toBe('Unable to create account with this email');
    });

    it('should create user and return 201 on successful registration', async () => {
      const { validatePassword } = await import('../services/passwordService');
      (validatePassword as any).mockReturnValue({ valid: true, errors: [] });
      mockStorage.getUserByEmail.mockResolvedValue(undefined);
      mockStorage.createUserWithPassword.mockResolvedValue({
        id: 'new-user-1',
        email: 'newuser@example.com',
        firstName: 'New',
        lastName: 'User',
        emailVerified: false,
      });
      mockStorage.setEmailVerificationToken.mockResolvedValue(undefined);
      mockStorage.getInviteByToken.mockResolvedValue(null);

      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'newuser@example.com', password: 'SecurePass1!', firstName: 'New', lastName: 'User' })
        .expect(201);

      expect(res.body.message).toBe('Account created successfully');
      expect(res.body.user.email).toBe('newuser@example.com');
      expect(mockStorage.createUserWithPassword).toHaveBeenCalledOnce();
    });

    it('should return 400 for invalid password', async () => {
      const { validatePassword } = await import('../services/passwordService');
      (validatePassword as any).mockReturnValue({ valid: false, errors: ['Too short'] });

      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'newuser@example.com', password: 'short' })
        .expect(400);

      expect(res.body.message).toBe('Password does not meet requirements');
      expect(res.body.errors).toContain('Too short');
    });
  });

  // ---- Self-service sign-up switch (SELF_SIGNUP_ENABLED) ----

  describe('self-service sign-up switch', () => {
    const signupBody = {
      practiceName: 'Synthetic Practice',
      email: 'owner@example.com',
      password: 'SecurePass1!',
      firstName: 'Sam',
      lastName: 'Sample',
    };
    const pendingInvite = {
      id: 7,
      email: 'invited@example.com',
      status: 'pending',
      practiceId: 42,
      role: 'therapist',
    };

    beforeEach(() => { delete process.env.SELF_SIGNUP_ENABLED; });
    afterEach(() => { delete process.env.SELF_SIGNUP_ENABLED; });

    function expectNothingCreated() {
      expect(mockStorage.getUserByEmail).not.toHaveBeenCalled();
      expect(mockStorage.createPractice).not.toHaveBeenCalled();
      expect(mockStorage.createUserWithPassword).not.toHaveBeenCalled();
      expect(mockStorage.setEmailVerificationToken).not.toHaveBeenCalled();
    }

    it('reports the switch as off by default and on only for "true"', async () => {
      let res = await request(app).get('/api/auth/signup-status').expect(200);
      expect(res.body).toEqual({ selfSignupEnabled: false });

      process.env.SELF_SIGNUP_ENABLED = '1';
      res = await request(app).get('/api/auth/signup-status').expect(200);
      expect(res.body).toEqual({ selfSignupEnabled: false });

      process.env.SELF_SIGNUP_ENABLED = 'true';
      res = await request(app).get('/api/auth/signup-status').expect(200);
      expect(res.body).toEqual({ selfSignupEnabled: true });
    });

    it('refuses POST /signup with 403 and creates nothing when the switch is not set', async () => {
      const res = await request(app).post('/api/auth/signup').send(signupBody).expect(403);

      expect(res.body.code).toBe('SELF_SIGNUP_DISABLED');
      expect(res.body.message).toMatch(/not available/i);
      expect(res.body.user).toBeUndefined();
      expectNothingCreated();
    });

    it('refuses POST /signup for any value other than "true"', async () => {
      for (const value of ['false', '1', 'yes', '']) {
        process.env.SELF_SIGNUP_ENABLED = value;
        await request(app).post('/api/auth/signup').send(signupBody).expect(403);
      }
      expectNothingCreated();
    });

    it('lets POST /signup through to its own checks when the switch is "true"', async () => {
      process.env.SELF_SIGNUP_ENABLED = 'true';

      // Missing fields: the handler's own validation answers, not the switch.
      const res = await request(app).post('/api/auth/signup').send({ email: 'owner@example.com' }).expect(400);
      expect(res.body.code).toBeUndefined();
      expect(res.body.message).toMatch(/All fields are required/);

      // An existing address is still looked up and refused as before.
      mockStorage.getUserByEmail.mockResolvedValue({ id: 'existing-user', email: 'owner@example.com' });
      const taken = await request(app).post('/api/auth/signup').send(signupBody).expect(400);
      expect(taken.body.message).toBe('Unable to create account with this email');
      expect(mockStorage.getUserByEmail).toHaveBeenCalledWith('owner@example.com');
      expect(mockStorage.createPractice).not.toHaveBeenCalled();
    });

    it('refuses POST /register without an invite when the switch is not set', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'walkup@example.com', password: 'SecurePass1!', firstName: 'Wal', lastName: 'Kup' })
        .expect(403);

      expect(res.body.code).toBe('SELF_SIGNUP_DISABLED');
      expect(res.body.user).toBeUndefined();
      expectNothingCreated();
      expect(mockStorage.getInviteByToken).not.toHaveBeenCalled();
    });

    it('treats an empty invite token as no invite', async () => {
      await request(app)
        .post('/api/auth/register')
        .send({ email: 'walkup@example.com', password: 'SecurePass1!', inviteToken: '' })
        .expect(403);
      expectNothingCreated();
    });

    it('still registers an invited user while the switch is off', async () => {
      mockStorage.getUserByEmail.mockResolvedValue(undefined);
      mockStorage.getInviteByToken.mockResolvedValue(pendingInvite);
      mockStorage.createUserWithPassword.mockResolvedValue({
        id: 'invited-user-1',
        email: 'invited@example.com',
        firstName: 'In',
        lastName: 'Vited',
      });
      mockStorage.setEmailVerificationToken.mockResolvedValue(undefined);
      mockStorage.updateInviteStatus.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'invited@example.com', password: 'SecurePass1!', firstName: 'In', lastName: 'Vited', inviteToken: 'invite-token-1' })
        .expect(201);

      expect(res.body.user.email).toBe('invited@example.com');
      expect(mockStorage.getInviteByToken).toHaveBeenCalledWith('invite-token-1');
      expect(mockStorage.createUserWithPassword).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'invited@example.com', practiceId: 42, role: 'therapist' }),
      );
      expect(mockStorage.updateInviteStatus).toHaveBeenCalledWith(7, 'accepted', expect.any(Date));
    });

    it('still refuses an unknown or used invite token while the switch is off', async () => {
      mockStorage.getUserByEmail.mockResolvedValue(undefined);
      for (const invite of [null, { ...pendingInvite, status: 'accepted' }]) {
        mockStorage.getInviteByToken.mockResolvedValue(invite);
        const res = await request(app)
          .post('/api/auth/register')
          .send({ email: 'invited@example.com', password: 'SecurePass1!', inviteToken: 'invite-token-x' })
          .expect(400);
        expect(res.body.message).toBe('Invalid or expired invite');
      }
      expect(mockStorage.createUserWithPassword).not.toHaveBeenCalled();
    });

    it('still refuses an invite issued to a different address while the switch is off', async () => {
      mockStorage.getUserByEmail.mockResolvedValue(undefined);
      mockStorage.getInviteByToken.mockResolvedValue(pendingInvite);

      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'someone-else@example.com', password: 'SecurePass1!', inviteToken: 'invite-token-1' })
        .expect(400);

      expect(res.body.message).toBe('Email does not match invite');
      expect(mockStorage.createUserWithPassword).not.toHaveBeenCalled();
    });

    it('leaves password reset for existing users working while the switch is off', async () => {
      mockStorage.getUserByEmail.mockResolvedValue(undefined);
      await request(app).post('/api/auth/forgot-password').send({ email: 'someone@example.com' }).expect(200);
    });
  });

  // ---- POST /api/auth/forgot-password ----

  describe('POST /api/auth/forgot-password', () => {
    it('should return 400 when email is not provided', async () => {
      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({})
        .expect(400);

      expect(res.body.message).toBe('Email is required');
    });

    it('should return 200 even when email does not exist (prevents enumeration)', async () => {
      mockStorage.getUserByEmail.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'nobody@example.com' })
        .expect(200);

      expect(res.body.message).toMatch(/If an account exists/i);
      expect(mockStorage.setPasswordResetToken).not.toHaveBeenCalled();
    });

    it('should generate a reset token and return 200 when user exists', async () => {
      mockStorage.getUserByEmail.mockResolvedValue({
        id: 'user-123',
        email: 'user@example.com',
        firstName: 'John',
      });
      mockStorage.setPasswordResetToken.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'user@example.com' })
        .expect(200);

      expect(res.body.message).toMatch(/If an account exists/i);
      expect(mockStorage.setPasswordResetToken).toHaveBeenCalledWith(
        'user-123',
        'secure-token-abc',
        expect.any(Date),
      );
    });
  });

  // ---- POST /api/auth/reset-password ----

  describe('POST /api/auth/reset-password', () => {
    it('should return 400 when token is missing', async () => {
      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({ password: 'NewSecure1!' })
        .expect(400);

      expect(res.body.message).toBe('Token and password are required');
    });

    it('should return 400 when reset token is invalid', async () => {
      mockStorage.getUserByPasswordResetToken.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({ token: 'bad-token', password: 'NewSecure1!' })
        .expect(400);

      expect(res.body.message).toBe('Invalid or expired reset token');
    });

    it('should reset password and return 200 for valid token', async () => {
      const { isTokenExpired } = await import('../services/passwordService');
      (isTokenExpired as any).mockReturnValue(false);

      mockStorage.getUserByPasswordResetToken.mockResolvedValue({
        id: 'user-123',
        email: 'user@example.com',
        passwordResetExpires: new Date(Date.now() + 60 * 60 * 1000),
      });
      mockStorage.updatePasswordHash.mockResolvedValue(undefined);
      mockStorage.clearPasswordResetToken.mockResolvedValue(undefined);
      mockStorage.resetFailedLoginAttempts.mockResolvedValue(undefined);
      mockStorage.clearAllUserSessions.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({ token: 'valid-token', password: 'NewSecure1!' })
        .expect(200);

      expect(res.body.message).toMatch(/Password reset successfully/i);
      expect(mockStorage.updatePasswordHash).toHaveBeenCalledWith('user-123', 'hashed-password');
    });

    it('should return 400 when reset token has expired', async () => {
      const { isTokenExpired } = await import('../services/passwordService');
      (isTokenExpired as any).mockReturnValue(true);

      mockStorage.getUserByPasswordResetToken.mockResolvedValue({
        id: 'user-123',
        passwordResetExpires: new Date(Date.now() - 1000),
      });
      mockStorage.clearPasswordResetToken.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({ token: 'expired-token', password: 'NewSecure1!' })
        .expect(400);

      expect(res.body.message).toBe('Reset token has expired');
    });
  });

  // ---- POST /api/auth/verify-email ----

  describe('POST /api/auth/verify-email', () => {
    it('should return 400 when token is missing', async () => {
      const res = await request(app)
        .post('/api/auth/verify-email')
        .send({})
        .expect(400);

      expect(res.body.message).toBe('Verification token is required');
    });

    it('should return 400 for invalid verification token', async () => {
      mockStorage.getUserByEmailVerificationToken.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/auth/verify-email')
        .send({ token: 'bad-token' })
        .expect(400);

      expect(res.body.message).toBe('Invalid verification token');
    });

    it('should verify email and return 200 for valid token', async () => {
      const { isTokenExpired } = await import('../services/passwordService');
      (isTokenExpired as any).mockReturnValue(false);

      mockStorage.getUserByEmailVerificationToken.mockResolvedValue({
        id: 'user-123',
        emailVerificationExpires: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      mockStorage.verifyEmail.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/api/auth/verify-email')
        .send({ token: 'valid-verify-token' })
        .expect(200);

      expect(res.body.message).toBe('Email verified successfully');
      expect(mockStorage.verifyEmail).toHaveBeenCalledWith('user-123');
    });
  });

  // ---- GET /api/auth/user ----

  describe('GET /api/auth/user', () => {
    // This router is mounted at /api/auth BEFORE server/routes/auth.ts is
    // mounted at /api, so any `/user` handler here silently shadows the real
    // one (which carries mfaRequired / mfaChallengeRequired / isPlatformAdmin).
    // From 2026-03 to 2026-11-03 it did exactly that and every MFA-setup user
    // got a dead dashboard. The authenticated case is covered end-to-end, in
    // production mount order, by authUserRouteShadowing.test.ts.
    it('is NOT handled by the local-auth router (it belongs to routes/auth.ts)', async () => {
      const authenticatedApp = express();
      authenticatedApp.use(express.json());
      authenticatedApp.use((req: any, _res, next) => {
        req.session = {};
        req.isAuthenticated = () => true;
        req.user = { claims: { sub: 'user-123' } };
        next();
      });
      authenticatedApp.use('/api/auth', localAuthRouter);
      mockStorage.getUser.mockResolvedValue({ id: 'user-123', email: 'user@example.com' });

      await request(authenticatedApp).get('/api/auth/user').expect(404);
      expect(mockStorage.getUser).not.toHaveBeenCalled();
    });
  });

  // ---- POST /api/auth/logout ----

  describe('POST /api/auth/logout', () => {
    it('should log out and clear session cookies', async () => {
      const res = await request(app)
        .post('/api/auth/logout')
        .expect(200);

      expect(res.body.message).toBe('Logged out successfully');
    });
  });

  // ---- Login attempt auditing (LocalStrategy verify callback) ----

  describe('login attempt auditing', () => {
    // passport.use is called once at module load; grab the strategy during
    // collection, before beforeEach's clearAllMocks wipes the recorded call.
    const strategy: any = (passport.use as any).mock.calls[0][0];

    const fakeReq = () =>
      ({ ip: '203.0.113.9', get: () => 'test-agent' }) as any;

    const runVerify = (email: string, password: string) =>
      new Promise<{ user: any; info: any }>((resolve, reject) => {
        strategy._verify(fakeReq(), email, password, (err: any, user: any, info: any) => {
          if (err) return reject(err);
          resolve({ user, info });
        });
      });

    const baseUser = {
      id: 'user-1',
      email: 'dan@example.com',
      practiceId: 7,
      passwordHash: 'argon2-hash',
      firstName: 'Dan',
      lastName: 'K',
      lockoutUntil: null,
    };

    it('records unknown_email with a generic public message', async () => {
      mockStorage.getUserByEmail.mockResolvedValue(undefined);

      const { user, info } = await runVerify('nobody@example.com', 'pw');

      expect(user).toBe(false);
      expect(info.message).toBe('Invalid email or password');
      expect(mockStorage.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventCategory: 'auth',
          eventType: 'login',
          success: false,
          ipAddress: '203.0.113.9',
          details: expect.objectContaining({ reason: 'unknown_email', email: 'nobody@example.com' }),
        })
      );
    });

    it('records wrong_password with attempt count, message stays generic', async () => {
      const ps = await import('../services/passwordService');
      (ps.verifyPassword as any).mockResolvedValue(false);
      mockStorage.getUserByEmail.mockResolvedValue(baseUser);
      mockStorage.incrementFailedLoginAttempts.mockResolvedValue(2);

      const { user, info } = await runVerify('dan@example.com', 'wrong');

      expect(user).toBe(false);
      expect(info.message).toBe('Invalid email or password');
      expect(mockStorage.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          practiceId: 7,
          success: false,
          details: expect.objectContaining({ reason: 'wrong_password', failedAttempts: 2 }),
        })
      );
    });

    it('records account_locked with remaining minutes', async () => {
      const ps = await import('../services/passwordService');
      (ps.isAccountLocked as any).mockReturnValue(true);
      mockStorage.getUserByEmail.mockResolvedValue(baseUser);

      const { user, info } = await runVerify('dan@example.com', 'pw');

      expect(user).toBe(false);
      expect(info.message).toContain('25 minutes');
      expect(mockStorage.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          details: expect.objectContaining({ reason: 'account_locked', remainingMinutes: 25 }),
        })
      );
    });

    it('records success on valid login', async () => {
      mockStorage.getUserByEmail.mockResolvedValue(baseUser);

      const { user } = await runVerify('dan@example.com', 'right');

      expect(user).toMatchObject({ claims: { sub: 'user-1' } });
      expect(mockStorage.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          details: expect.objectContaining({ reason: 'success' }),
        })
      );
    });

    it('does not fail the login when audit write fails', async () => {
      mockStorage.getUserByEmail.mockResolvedValue(baseUser);
      mockStorage.createAuditLog.mockRejectedValue(new Error('db down'));

      const { user } = await runVerify('dan@example.com', 'right');

      expect(user).toMatchObject({ claims: { sub: 'user-1' } });
    });
  });
});
