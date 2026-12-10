/**
 * Links written by real route handlers, in each environment.
 *
 * Three handlers stand for the three kinds of fallback the code had:
 *   - password reset           fell back to the request's Host header
 *   - intake invite            fell back to the production address
 *   - portal link              refused when nothing was configured
 *
 * MOCKED: storage (every method), the database handle, the mail service
 * (captures what would be sent; nothing is sent), logging, audit, rate
 * limits and the sign-in middleware. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const h = vi.hoisted(() => {
  const impl: Record<string, (...args: any[]) => any> = {};
  const fns: Record<string, any> = {};
  const storage = new Proxy({}, {
    get(_t, name: string) {
      if (name === 'then') return undefined;
      if (!fns[name]) fns[name] = async (...args: any[]) => (impl[name] ? impl[name](...args) : undefined);
      return fns[name];
    },
  });
  return { impl, storage, sendEmail: vi.fn(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } };
});

vi.mock('../storage', () => ({ storage: h.storage }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}), getPool: async () => ({}), dbReady: Promise.resolve() }));
vi.mock('../services/emailService', () => ({ sendEmail: h.sendEmail, isSmtpConfigured: () => true }));
vi.mock('../email', () => ({
  isEmailConfigured: () => true, sendEmailVerificationEmail: vi.fn(), sendPasswordResetEmail: vi.fn(), sendSecurityAlertEmail: vi.fn(),
}));
vi.mock('../middleware/auditMiddleware', () => ({ logAuditEvent: vi.fn() }));
vi.mock('../services/logger', () => ({ default: h.logger }));
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const pass = (_req: any, _res: any, next: any) => next();
  return {
    ...(await importOriginal<typeof import('../middleware/rate-limiter')>()),
    authLimiter: pass, mfaChallengeLimiter: pass, uploadLimiter: pass, passwordResetLimiter: pass,
  };
});
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'staff-1' } };
    req.userPracticeId = 11;
    req.userRole = 'admin';
    next();
  },
  setupAuth: vi.fn(),
}));

import patientsRouter from '../routes/patients';
import localAuthRouter from '../routes/localAuth';

const DEMO = 'https://demo.therapybillai.com';
const ATTACKER = 'attacker.example.test';
const PATIENT = { id: 1001, practiceId: 11, firstName: 'Syn', lastName: 'Patient', email: 'syn.patient@synthetic.test' };
const MANAGED = ['DEMO_ENVIRONMENT', 'APP_URL', 'BASE_URL', 'ALLOWED_ORIGINS'];
const saved: Record<string, string | undefined> = {};

function buildApp(): Express {
  const app = express();
  app.set('trust proxy', true); // as deployed behind the load balancer: forwarded headers are honoured by Express
  app.use(express.json());
  app.use('/api/patients', patientsRouter);
  app.use('/api/auth', localAuthRouter);
  return app;
}

/** Every absolute link in everything handed to the mail service. */
const linksSent = (): string[] =>
  h.sendEmail.mock.calls.flatMap(([mail]: any[]) => `${mail.html ?? ''}\n${mail.text ?? ''}`.match(/https?:\/\/[^\s"'<>)]+/g) ?? []);
const hostsSent = () => Array.from(new Set(linksSent().map((link) => new URL(link).host))).sort();

/** A request dressed up with every header that could name another host. */
const hostile = (test: request.Test) =>
  test
    .set('Host', ATTACKER)
    .set('X-Forwarded-Host', ATTACKER)
    .set('X-Forwarded-Proto', 'https')
    .set('Origin', `https://${ATTACKER}`)
    .set('Referer', `https://${ATTACKER}/page`)
    .set('Forwarded', `host=${ATTACKER};proto=https`);

const forgot = (app: Express) => hostile(request(app).post('/api/auth/forgot-password')).send({ email: 'staff@synthetic.test' });
const invite = (app: Express) => hostile(request(app).post('/api/patients/1001/send-intake-invite')).send({});
const portal = (app: Express) => hostile(request(app).post('/api/patients/1001/send-portal-link')).send({});

let app: Express;
beforeEach(() => {
  vi.clearAllMocks();
  for (const name of MANAGED) { saved[name] = process.env[name]; delete process.env[name]; }
  for (const key of Object.keys(h.impl)) delete h.impl[key];
  h.impl.getPatient = async () => PATIENT;
  h.impl.getPractice = async (id: number) => ({ id, name: 'Synthetic Practice' });
  h.impl.getUserByEmail = async (email: string) => ({ id: 'staff-1', email, firstName: 'Syn' });
  h.impl.getPatientConsents = async () => [];
  h.impl.getPatientPortalAccess = async () => undefined;
  h.impl.createPatientPortalAccess = async () => ({ id: 41 });
  h.impl.createMagicLink = async () => ({ token: 'magic-token-synthetic' });
  h.sendEmail.mockResolvedValue({ success: true });
  app = buildApp();
});
afterEach(() => {
  for (const name of MANAGED) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe('demo environment: every link uses the configured demo address', () => {
  beforeEach(() => {
    process.env.DEMO_ENVIRONMENT = 'true';
    process.env.APP_URL = DEMO;
    process.env.ALLOWED_ORIGINS = DEMO;
  });

  it('password reset: the link is on the demo host, whatever the request headers claim', async () => {
    const res = await forgot(app);
    expect(res.status).toBe(200);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(hostsSent()).toEqual(['demo.therapybillai.com']);
    expect(linksSent().some((link) => link.startsWith(`${DEMO}/reset-password/`))).toBe(true);
    expect(JSON.stringify(h.sendEmail.mock.calls)).not.toContain(ATTACKER);
    expect(JSON.stringify(h.sendEmail.mock.calls)).not.toMatch(/app\.therapybillai\.com|localhost/);
  });

  it('if the address were missing, no link is built: the request fails and nothing is handed to the mail service', async () => {
    delete process.env.APP_URL;
    const res = await forgot(app);
    expect(res.status).toBe(500);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('a malformed address is treated the same way: no link from the request, production or localhost', async () => {
    process.env.APP_URL = 'https://demo.therapybillai.com/app?x=1';
    const res = await forgot(app);
    expect(res.status).toBe(500);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});

describe('switch off, nothing configured (production today): each handler behaves exactly as before', () => {
  it('password reset still uses the address the request names (the previous fallback)', async () => {
    const res = await forgot(app);
    expect(res.status).toBe(200);
    expect(hostsSent()).toEqual([ATTACKER]);
  });

  it('intake invite still uses the production address', async () => {
    const res = await invite(app);
    expect(res.status).toBe(200);
    expect(hostsSent()).toEqual(['app.therapybillai.com']);
  });

  it('portal link still answers 503 and creates nothing to send', async () => {
    const res = await portal(app);
    expect(res.status).toBe(503);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});

describe('switch off, address configured (production after the task-definition change)', () => {
  it.each([
    ['APP_URL', { APP_URL: 'https://app.example.test' }],
    ['BASE_URL only (compatibility name)', { BASE_URL: 'https://app.example.test/' }],
    ['both, APP_URL wins', { APP_URL: 'https://app.example.test', BASE_URL: 'https://other.example.test' }],
  ])('%s: all three handlers link to the configured address and ignore the request headers', async (_label, values) => {
    Object.assign(process.env, values);
    expect((await forgot(app)).status).toBe(200);
    expect((await invite(app)).status).toBe(200);
    expect((await portal(app)).status).toBe(200);
    expect(h.sendEmail).toHaveBeenCalledTimes(3);
    expect(hostsSent()).toEqual(['app.example.test']);
    expect(JSON.stringify(h.sendEmail.mock.calls)).not.toContain(ATTACKER);
  });

  it('a malformed value is ignored: the handlers fall back to their previous behavior instead of using it', async () => {
    process.env.APP_URL = 'https://app.example.test/path';
    expect((await invite(app)).status).toBe(200);
    expect(hostsSent()).toEqual(['app.therapybillai.com']);
    expect((await portal(app)).status).toBe(503);
  });
});
