/**
 * Endpoints whose purpose is to send something, in the demo environment.
 *
 * Each of these answered as if the message had gone out whatever the send
 * returned. In the demo environment nothing is sent, so each one now
 * refuses up front: 503, success false, before a link or token is created,
 * before any "sent" state is written, and before a message is built.
 *
 * With the switch off the handlers are unchanged; the two patient routes
 * are exercised that way here too, with the mail service replaced.
 *
 * MOCKED: storage (every method), the database handle, the mail and SMS
 * services, the transport factory, templates, logging, audit, and the
 * sign-in middleware. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

process.env.BASE_URL = 'https://synthetic.test';

const h = vi.hoisted(() => {
  const calls: string[] = [];
  const impl: Record<string, (...args: any[]) => any> = {};
  const fns: Record<string, any> = {};
  const storage = new Proxy({}, {
    get(_t, name: string) {
      if (name === 'then') return undefined;
      if (!fns[name]) {
        fns[name] = async (...args: any[]) => {
          calls.push(name);
          return impl[name] ? impl[name](...args) : undefined;
        };
      }
      return fns[name];
    },
  });
  return {
    calls, impl, storage,
    sendEmail: vi.fn(), sendSMS: vi.fn(), sendMail: vi.fn(), createTransporter: vi.fn(),
    verificationEmail: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

vi.mock('../storage', () => ({ storage: h.storage }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}), getPool: async () => ({}), dbReady: Promise.resolve() }));
vi.mock('../services/emailService', () => ({ sendEmail: h.sendEmail, isSmtpConfigured: () => true }));
vi.mock('../services/smsService', () => ({ sendSMS: h.sendSMS, isSMSConfigured: () => true, default: { sendSMS: h.sendSMS } }));
vi.mock('../services/emailTransportFactory', () => ({
  createEmailTransporter: (...args: any[]) => { h.createTransporter(...args); return { sendMail: h.sendMail }; },
  isEmailTransportConfigured: () => true,
}));
vi.mock('../email', () => ({
  isEmailConfigured: () => true,
  sendEmailVerificationEmail: h.verificationEmail,
  sendPasswordResetEmail: vi.fn(),
  sendSecurityAlertEmail: vi.fn(),
}));
vi.mock('../services/emailTemplates', () => ({
  portalWelcome: vi.fn(() => ({ subject: 's', html: 'h', text: 't' })),
  intakeSubmissionNotification: vi.fn(),
}));
vi.mock('../middleware/auditMiddleware', () => ({ logAuditEvent: vi.fn() }));
vi.mock('../services/logger', () => ({ default: h.logger }));
vi.mock('../middleware/rate-limiter', async (importOriginal) => {
  const pass = (_req: any, _res: any, next: any) => next();
  return { ...(await importOriginal<typeof import('../middleware/rate-limiter')>()), authLimiter: pass, mfaChallengeLimiter: pass, uploadLimiter: pass };
});
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'staff-1' } };
    req.userPracticeId = 11;
    req.userRole = 'admin';
    req.isPlatformAdmin = false;
    next();
  },
  setupAuth: vi.fn(),
}));

import patientsRouter from '../routes/patients';
import reviewsRouter from '../routes/reviews';
import waitlistRouter from '../routes/waitlist';
import dailyReportRouter from '../routes/daily-report';
import localAuthRouter from '../routes/localAuth';

const PATIENT = { id: 1001, practiceId: 11, firstName: 'Syn', lastName: 'Patient', email: 'syn.patient@synthetic.test', phone: '5551230000' };
const REFUSAL_EMAIL = 'Email is not sent from the demo environment';
const REFUSAL_ANY = 'Email and text messages are not sent from the demo environment';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  // Stand-in for the session: the resend route reads req.user itself.
  app.use((req: any, _res, next) => { req.user = { claims: { sub: 'staff-1' } }; next(); });
  app.use('/api/patients', patientsRouter);
  app.use('/api', reviewsRouter);
  app.use('/api', waitlistRouter);
  app.use('/api/daily-report', dailyReportRouter);
  app.use('/api/auth', localAuthRouter);
  return app;
}

/** Storage calls that create a link or token, or record that something was sent. */
const WRITES = /^(create|update|set|mark|delete|revoke|upsert|insert)/;
const writes = () => h.calls.filter((name) => WRITES.test(name));
const nothingSent = () => {
  expect(h.sendEmail).not.toHaveBeenCalled();
  expect(h.sendSMS).not.toHaveBeenCalled();
  expect(h.sendMail).not.toHaveBeenCalled();
  expect(h.createTransporter).not.toHaveBeenCalled();
  expect(h.verificationEmail).not.toHaveBeenCalled();
};
const everythingLogged = () => JSON.stringify(Object.values(h.logger).flatMap((fn: any) => fn.mock.calls));

let app: Express;

beforeEach(() => {
  vi.clearAllMocks();
  h.calls.length = 0;
  for (const key of Object.keys(h.impl)) delete h.impl[key];
  h.impl.getPatient = async () => PATIENT;
  h.impl.getPractice = async (id: number) => ({ id, name: 'Synthetic Practice' });
  h.impl.getUser = async (id: string) => ({ id, email: 'staff@synthetic.test', practiceId: 11, role: 'admin', emailVerified: false, firstName: 'Syn' });
  h.impl.hasRequiredTreatmentConsents = async () => ({ hasConsent: true, missingConsents: [] });
  h.impl.getPatientPortalAccess = async () => undefined;
  h.impl.getPatientConsents = async () => [];
  h.impl.createPatientPortalAccess = async () => ({ id: 41 });
  h.impl.createMagicLink = async () => ({ token: 'magic-token-synthetic' });
  h.sendEmail.mockResolvedValue({ success: true });
  delete process.env.DEMO_ENVIRONMENT;
  app = buildApp();
});
afterEach(() => {
  delete process.env.DEMO_ENVIRONMENT;
});

const ENDPOINTS: Array<{ name: string; message: string; call: (a: Express) => request.Test }> = [
  { name: 'POST /api/patients/:id/send-intake-invite', message: REFUSAL_EMAIL, call: (a) => request(a).post('/api/patients/1001/send-intake-invite').send({}) },
  { name: 'POST /api/patients/:id/send-portal-link', message: REFUSAL_EMAIL, call: (a) => request(a).post('/api/patients/1001/send-portal-link').send({}) },
  { name: 'POST /api/reviews/requests/:id/send', message: REFUSAL_ANY, call: (a) => request(a).post('/api/reviews/requests/5/send').send({ sendVia: 'both' }) },
  { name: 'POST /api/feedback/:id/request-google-post', message: REFUSAL_ANY, call: (a) => request(a).post('/api/feedback/5/request-google-post').send({ sendVia: 'both' }) },
  { name: 'POST /api/waitlist/:id/notify', message: REFUSAL_ANY, call: (a) => request(a).post('/api/waitlist/5/notify').send({ date: '2026-12-20', time: '10:00' }) },
  { name: 'GET /api/daily-report/send', message: REFUSAL_EMAIL, call: (a) => request(a).get('/api/daily-report/send') },
  { name: 'POST /api/auth/resend-verification', message: REFUSAL_EMAIL, call: (a) => request(a).post('/api/auth/resend-verification').send({}) },
];

describe('demo switch ON: send endpoints refuse before any side effect', () => {
  it.each(ENDPOINTS)('$name -> 503, not sent, nothing created or recorded', async (endpoint) => {
    process.env.DEMO_ENVIRONMENT = 'true';
    const res = await endpoint.call(app);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      success: false, sent: false, code: 'DEMO_OUTBOUND_BLOCKED', message: endpoint.message, error: endpoint.message,
    });
    expect(res.text).not.toMatch(/sent successfully|link sent|request sent|notified|magic-token/i);
    nothingSent();
    expect(writes()).toEqual([]);
  });

  it('the two patient routes create no portal access, link or token and log nothing about the patient', async () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    for (const route of ['send-intake-invite', 'send-portal-link']) {
      h.calls.length = 0;
      const res = await request(app).post(`/api/patients/1001/${route}`).send({});
      expect(res.status, route).toBe(503);
      for (const name of ['createMagicLink', 'createPatientPortalAccess', 'updatePatientPortalMagicLink', 'getPatientPortalAccess']) {
        expect(h.calls, `${route}: ${name}`).not.toContain(name);
      }
    }
    const logged = everythingLogged();
    expect(logged).not.toContain(PATIENT.email);
    expect(logged).not.toContain(PATIENT.phone);
    expect(logged).not.toContain('magic-token');
  });

  it('checks that come before the refusal still answer first (missing patient, no email on file)', async () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    h.impl.getPatient = async () => undefined;
    expect((await request(app).post('/api/patients/1001/send-intake-invite').send({})).status).toBe(404);
    expect((await request(app).post('/api/patients/1001/send-portal-link').send({})).status).toBe(404);
    h.impl.getPatient = async () => ({ ...PATIENT, email: null });
    expect((await request(app).post('/api/patients/1001/send-intake-invite').send({})).status).toBe(400);
    expect((await request(app).post('/api/patients/1001/send-portal-link').send({})).status).toBe(400);
    nothingSent();
    expect(writes()).toEqual([]);
  });
});

describe('demo switch OFF (control): the patient routes behave as before (mail service replaced)', () => {
  it('send-intake-invite creates the link, hands the message to the mail service, and answers 200', async () => {
    const res = await request(app).post('/api/patients/1001/send-intake-invite').send({});
    expect(res.status).toBe(200);
    expect(h.calls).toContain('createPatientPortalAccess');
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0].to).toBe(PATIENT.email);
  });

  it('send-portal-link creates the link, hands the message to the mail service, and answers 200', async () => {
    const res = await request(app).post('/api/patients/1001/send-portal-link').send({});
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Portal access link sent');
    expect(h.calls).toContain('createMagicLink');
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each(ENDPOINTS)('$name is not refused with the demo answer', async (endpoint) => {
    const res = await endpoint.call(app);
    expect(res.body?.code).not.toBe('DEMO_OUTBOUND_BLOCKED');
  });
});
