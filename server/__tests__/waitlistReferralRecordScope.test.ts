/**
 * Waitlist entries, referral sources, referrals and survey assignments are
 * read and changed only inside the caller's own practice
 * (routes/waitlist.ts, routes/referrals.ts, routes/surveys.ts).
 *
 * A record of another practice gets the same answer as one that does not
 * exist; nothing is read for it, written for it, sent for it or returned
 * about it. What a create or update points at -- a patient, a referral
 * source, an appointment -- must belong to the same practice. A practice
 * named in the request changes nothing, for any caller.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;
const ROLES = ['therapist', 'billing', 'admin'] as const;
const NO_PRACTICE = { message: 'Your account is not assigned to a practice.', code: 'NO_PRACTICE' };

const { mockStorage, authCtx, fakeDb, sendMail, sendEmail } = vi.hoisted(() => {
  const inserted: any[] = [];
  const fakeDb = {
    inserted,
    templates: [] as any[],
    select: () => ({ from: () => ({ where: async () => fakeDb.templates }) }),
    insert: () => ({
      values: (rows: any[]) => ({
        returning: async () => {
          const out = rows.map((r, i) => ({ id: 1000 + inserted.length + i, ...r }));
          inserted.push(...out);
          return out;
        },
      }),
    }),
  };
  return {
    fakeDb,
    sendMail: vi.fn(async () => ({})),
    sendEmail: vi.fn(async () => ({ success: true })),
    authCtx: { role: 'therapist', practiceId: 22 as number | null, isPlatformAdmin: false },
    mockStorage: {
      getUser: vi.fn(),
      getPatient: vi.fn(),
      getPractice: vi.fn(),
      getAppointment: vi.fn(),
      createAppointment: vi.fn(),
      getWaitlist: vi.fn(),
      getWaitlistEntry: vi.fn(),
      createWaitlistEntry: vi.fn(),
      updateWaitlistEntry: vi.fn(),
      deleteWaitlistEntry: vi.fn(),
      markWaitlistNotified: vi.fn(),
      markWaitlistScheduled: vi.fn(),
      getReferralSource: vi.fn(),
      createReferralSource: vi.fn(),
      updateReferralSource: vi.fn(),
      deleteReferralSource: vi.fn(),
      getReferral: vi.fn(),
      getReferralWithDetails: vi.fn(),
      createReferral: vi.fn(),
      updateReferral: vi.fn(),
      updateReferralStatus: vi.fn(),
      getReferralCommunications: vi.fn(),
      createReferralCommunication: vi.fn(),
    },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: fakeDb, getDb: async () => fakeDb }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../email', () => ({ isEmailConfigured: () => true }));
vi.mock('../services/emailTransportFactory', () => ({ createEmailTransporter: () => ({ sendMail }) }));
vi.mock('../services/smsService', () => ({ isSMSConfigured: () => false, sendSMS: vi.fn() }));
vi.mock('../services/emailService', () => ({ sendEmail }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', claims: { sub: 'u1' } };
    req.userPracticeId = authCtx.practiceId;
    req.userRole = authCtx.role;
    req.isPlatformAdmin = authCtx.isPlatformAdmin;
    next();
  },
}));

import waitlistRouter from '../routes/waitlist';
import referralsRouter from '../routes/referrals';
import surveysRouter from '../routes/surveys';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', waitlistRouter);
  app.use('/api', referralsRouter);
  app.use('/api/surveys', surveysRouter);
  return app;
}

function signInAs(role: string, opts: { practiceId?: number | null; platform?: boolean } = {}) {
  authCtx.role = role;
  authCtx.practiceId = opts.practiceId === undefined ? OWN : opts.practiceId;
  authCtx.isPlatformAdmin = !!opts.platform;
}

/** Storage calls that would write, send or create something. */
const WRITES = [
  'createAppointment', 'createWaitlistEntry', 'updateWaitlistEntry', 'deleteWaitlistEntry',
  'markWaitlistNotified', 'markWaitlistScheduled',
  'createReferralSource', 'updateReferralSource', 'deleteReferralSource',
  'createReferral', 'updateReferral', 'updateReferralStatus', 'createReferralCommunication',
] as const;
function expectNothingWritten() {
  for (const name of WRITES) expect(mockStorage[name], name).not.toHaveBeenCalled();
  expect(sendMail).not.toHaveBeenCalled();
  expect(sendEmail).not.toHaveBeenCalled();
  expect(fakeDb.inserted).toHaveLength(0);
}

const SLOT = { date: '2026-12-10', startTime: '10:00', endTime: '11:00' };
const ownEntry = { id: 5, practiceId: OWN, patientId: 70, therapistId: 't-own', status: 'offered', offeredSlot: SLOT, respondBy: null, appointmentType: 'Follow-up', notes: 'own note' };
const theirEntry = { id: 6, practiceId: OTHER, patientId: 80, therapistId: 't-other', status: 'offered', offeredSlot: SLOT, respondBy: null, appointmentType: 'Follow-up', notes: 'their private note' };

let app: Express;
beforeEach(() => {
  vi.clearAllMocks();
  signInAs('therapist');
  fakeDb.inserted.length = 0;
  fakeDb.templates = [{ id: 42, practiceId: OWN, name: 'Synthetic survey' }];

  mockStorage.getPatient.mockImplementation(async (id: number) =>
    id === 70 ? { id: 70, practiceId: OWN, firstName: 'Own', email: 'own@synthetic.test' }
      : id === 71 ? { id: 71, practiceId: OWN, firstName: 'Own2', email: null }
      : id === 80 ? { id: 80, practiceId: OTHER, firstName: 'Theirs', email: 'theirs@synthetic.test' }
      : undefined);
  mockStorage.getPractice.mockImplementation(async (id: number) => ({ id, name: `Practice ${id}` }));
  mockStorage.getAppointment.mockImplementation(async (id: number) =>
    id === 40 ? { id: 40, practiceId: OWN } : id === 41 ? { id: 41, practiceId: OTHER } : undefined);
  mockStorage.createAppointment.mockImplementation(async (a: any) => ({ id: 900, ...a }));
  mockStorage.getWaitlist.mockResolvedValue([]);
  mockStorage.getWaitlistEntry.mockImplementation(async (id: number) => (id === 5 ? ownEntry : id === 6 ? theirEntry : undefined));
  mockStorage.createWaitlistEntry.mockImplementation(async (e: any) => ({ id: 7, ...e }));
  mockStorage.updateWaitlistEntry.mockImplementation(async (id: number, u: any) => ({ ...ownEntry, id, ...u }));
  mockStorage.markWaitlistNotified.mockImplementation(async (id: number) => ({ ...ownEntry, id, status: 'notified' }));
  mockStorage.markWaitlistScheduled.mockImplementation(async (id: number, appointmentId: number) => ({ ...ownEntry, id, status: 'scheduled', scheduledAppointmentId: appointmentId }));

  mockStorage.getReferralSource.mockImplementation(async (id: number) =>
    id === 3 ? { id: 3, practiceId: OWN, name: 'Own source' } : id === 4 ? { id: 4, practiceId: OTHER, name: 'Their source', phone: '555-0100' } : undefined);
  mockStorage.createReferralSource.mockImplementation(async (s: any) => ({ id: 9, ...s }));
  mockStorage.updateReferralSource.mockImplementation(async (id: number, u: any) => ({ id, practiceId: OWN, ...u }));
  mockStorage.getReferral.mockImplementation(async (id: number) =>
    id === 30 ? { id: 30, practiceId: OWN, patientId: 70, referralSourceId: 3 }
      : id === 31 ? { id: 31, practiceId: OTHER, patientId: 80, referralSourceId: 4, reason: 'their private reason' }
      : id === 32 ? { id: 32, practiceId: OWN, patientId: 70, referralSourceId: 4 } // an own referral left pointing at another practice's source
      : undefined);
  mockStorage.getReferralWithDetails.mockImplementation(async (id: number) => {
    const referral = await mockStorage.getReferral(id);
    if (!referral) return null;
    return { referral, source: await mockStorage.getReferralSource(referral.referralSourceId), communications: [] };
  });
  mockStorage.createReferral.mockImplementation(async (r: any) => ({ id: 33, ...r }));
  mockStorage.updateReferral.mockImplementation(async (id: number, u: any) => ({ id, practiceId: OWN, ...u }));
  mockStorage.updateReferralStatus.mockImplementation(async (id: number, status: string) => ({ id, practiceId: OWN, status }));
  mockStorage.getReferralCommunications.mockResolvedValue([{ id: 1, referralId: 30, content: 'own' }]);
  mockStorage.createReferralCommunication.mockImplementation(async (c: any) => ({ id: 2, ...c }));

  app = buildApp();
});

// ---------------------------------------------------------------- waitlist

/** Every waitlist route that takes an entry id, as [method, suffix, body]. */
const ENTRY_ROUTES: Array<[string, string, any]> = [
  ['get', '', undefined],
  ['put', '', { notes: 'x', status: 'cancelled' }],
  ['patch', '', { notes: 'x', priority: 9 }],
  ['delete', '', undefined],
  ['post', '/accept', {}],
  ['post', '/decline', {}],
  ['post', '/notify', { date: '2026-12-10', time: '10:00' }],
  ['post', '/schedule', { appointmentId: 40 }],
];
const callEntry = (method: string, id: string, suffix: string, body: any, query = '') => {
  const req = (request(app) as any)[method](`/api/waitlist/${id}${suffix}${query}`);
  return body === undefined ? req : req.send(body);
};

describe('waitlist entries by id', () => {
  it.each(ROLES)("%s gets the same 404 for another practice's entry as for a missing or malformed id, on every route", async (role) => {
    signInAs(role);
    for (const [method, suffix, body] of ENTRY_ROUTES) {
      for (const id of ['6', '999', 'abc']) {
        const res = await callEntry(method, id, suffix, body);
        expect(res.status, `${method} ${suffix} ${id}`).toBe(404);
        expect(res.body, `${method} ${suffix} ${id}`).toEqual({ message: 'Waitlist entry not found' });
      }
    }
    expectNothingWritten();
    // The other practice's patient and practice are never looked up.
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
    expect(mockStorage.getPractice).not.toHaveBeenCalled();
  });

  it('a practice named in the request does not widen anyone, a platform admin included', async () => {
    signInAs('admin', { platform: true });
    for (const [method, suffix, body] of ENTRY_ROUTES) {
      const res = await callEntry(method, '6', suffix, body === undefined ? undefined : { ...body, practiceId: OTHER }, `?practiceId=${OTHER}`);
      expect(res.status, `${method} ${suffix}`).toBe(404);
    }
    expectNothingWritten();
  });

  it('an account with no practice is refused before the entry is read', async () => {
    signInAs('admin', { practiceId: null, platform: true });
    for (const [method, suffix, body] of ENTRY_ROUTES) {
      const res = await callEntry(method, '5', suffix, body);
      expect(res.status, `${method} ${suffix}`).toBe(403);
      expect(res.body).toEqual(NO_PRACTICE);
    }
    expect(mockStorage.getWaitlistEntry).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it.each(ROLES)('%s reads, changes and deletes an entry of their own practice', async (role) => {
    signInAs(role);
    expect((await callEntry('get', '5', '', undefined)).body).toEqual(ownEntry);
    expect((await callEntry('put', '5', '', { notes: 'a' })).status).toBe(200);
    expect((await callEntry('patch', '5', '', { priority: 3 })).status).toBe(200);
    expect(mockStorage.updateWaitlistEntry).toHaveBeenCalledWith(5, { notes: 'a' });
    expect(mockStorage.updateWaitlistEntry).toHaveBeenCalledWith(5, { priority: 3 });
    expect((await callEntry('delete', '5', '', undefined)).status).toBe(200);
    expect(mockStorage.deleteWaitlistEntry).toHaveBeenCalledWith(5);
  });

  it('accepting an own offer books the appointment in the caller\'s practice; declining returns the entry to waiting', async () => {
    const accepted = await callEntry('post', '5', '/accept', {});
    expect(accepted.status).toBe(200);
    expect(mockStorage.createAppointment).toHaveBeenCalledWith(expect.objectContaining({ practiceId: OWN, patientId: 70 }));
    expect(mockStorage.updateWaitlistEntry).toHaveBeenCalledWith(5, expect.objectContaining({ status: 'scheduled', scheduledAppointmentId: 900 }));

    const declined = await callEntry('post', '5', '/decline', {});
    expect(declined.status).toBe(200);
    expect(mockStorage.updateWaitlistEntry).toHaveBeenCalledWith(5, expect.objectContaining({ status: 'waiting' }));
    expect(mockStorage.getWaitlist).toHaveBeenCalledWith(OWN, { status: 'waiting' });
  });

  it('notifying an own entry contacts its patient in the practice\'s name', async () => {
    const res = await callEntry('post', '5', '/notify', { date: '2026-12-10', time: '10:00' });
    expect(res.status).toBe(200);
    expect(res.body.emailSent).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect((sendMail.mock.calls[0] as any[])[0].to).toBe('own@synthetic.test');
    expect(mockStorage.getPractice).toHaveBeenCalledWith(OWN);
    expect(mockStorage.markWaitlistNotified).toHaveBeenCalledWith(5, expect.objectContaining({ date: '2026-12-10' }));
  });

  it('an own entry whose patient belongs to another practice contacts nobody', async () => {
    mockStorage.getWaitlistEntry.mockResolvedValue({ ...ownEntry, patientId: 80 });
    const res = await callEntry('post', '5', '/notify', { date: '2026-12-10', time: '10:00' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Patient not found' });
    expect(sendMail).not.toHaveBeenCalled();
    expect(mockStorage.markWaitlistNotified).not.toHaveBeenCalled();
  });

  it('marking an own entry scheduled accepts only an appointment of the same practice, or none', async () => {
    expect((await callEntry('post', '5', '/schedule', { appointmentId: 40 })).status).toBe(200);
    expect(mockStorage.markWaitlistScheduled).toHaveBeenLastCalledWith(5, 40);
    expect((await callEntry('post', '5', '/schedule', {})).status).toBe(200);
    expect(mockStorage.markWaitlistScheduled).toHaveBeenLastCalledWith(5, undefined);
    mockStorage.markWaitlistScheduled.mockClear();

    for (const appointmentId of [41, 999, 'abc']) {
      const res = await callEntry('post', '5', '/schedule', { appointmentId });
      expect(res.status, String(appointmentId)).toBe(404);
      expect(res.body).toEqual({ message: 'Appointment not found' });
    }
    expect(mockStorage.markWaitlistScheduled).not.toHaveBeenCalled();
  });
});

describe('creating a waitlist entry', () => {
  it.each(ROLES)("%s adds a patient of their own practice, filed under that practice whatever the body says", async (role) => {
    signInAs(role);
    const res = await request(app).post(`/api/waitlist?practiceId=${OTHER}`).send({ patientId: '70', practiceId: OTHER, priority: 2 });
    expect(res.status).toBe(201);
    expect(mockStorage.createWaitlistEntry).toHaveBeenCalledWith({ patientId: 70, practiceId: OWN, priority: 2 });
  });

  it.each(ROLES)("%s gets the same 404 for another practice's patient as for a missing, malformed or absent one", async (role) => {
    signInAs(role);
    for (const body of [{ patientId: 80 }, { patientId: 999 }, { patientId: 'abc' }, {}]) {
      const res = await request(app).post('/api/waitlist').send(body);
      expect(res.status, JSON.stringify(body)).toBe(404);
      expect(res.body).toEqual({ message: 'Patient not found' });
    }
    expect(mockStorage.createWaitlistEntry).not.toHaveBeenCalled();
  });

  it('a platform admin naming another practice still files under their own, for their own patient only', async () => {
    signInAs('admin', { platform: true });
    const theirs = await request(app).post(`/api/waitlist?practiceId=${OTHER}`).send({ patientId: 80, practiceId: OTHER });
    expect(theirs.status).toBe(404);
    expect(mockStorage.createWaitlistEntry).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- referral sources

describe('referral sources', () => {
  it.each(ROLES)("%s gets the same 404 for another practice's source as for a missing or malformed id", async (role) => {
    signInAs(role);
    for (const id of ['4', '999', 'abc']) {
      const get = await request(app).get(`/api/referral-sources/${id}`);
      const patch = await request(app).patch(`/api/referral-sources/${id}`).send({ name: 'taken' });
      const del = await request(app).delete(`/api/referral-sources/${id}`);
      for (const res of [get, patch, del]) {
        expect(res.status, id).toBe(404);
        expect(res.body).toEqual({ message: 'Referral source not found' });
      }
    }
    expectNothingWritten();
  });

  it.each(ROLES)('%s reads, changes and deletes a source of their own practice', async (role) => {
    signInAs(role);
    expect((await request(app).get('/api/referral-sources/3')).body).toEqual({ id: 3, practiceId: OWN, name: 'Own source' });
    expect((await request(app).patch('/api/referral-sources/3').send({ name: 'Renamed' })).status).toBe(200);
    expect(mockStorage.updateReferralSource).toHaveBeenCalledWith(3, { name: 'Renamed' });
    expect((await request(app).delete('/api/referral-sources/3')).status).toBe(200);
    expect(mockStorage.deleteReferralSource).toHaveBeenCalledWith(3);
  });

  it.each([...ROLES, 'platform admin'])("a source created by a %s is filed under the caller's practice, whatever the request names", async (role) => {
    signInAs(role === 'platform admin' ? 'admin' : role, { platform: role === 'platform admin' });
    const res = await request(app).post(`/api/referral-sources?practiceId=${OTHER}`).send({ name: 'New', type: 'provider', practiceId: OTHER });
    expect(res.status).toBe(201);
    expect(mockStorage.createReferralSource).toHaveBeenCalledWith({ name: 'New', type: 'provider', practiceId: OWN });
  });

  it('a platform admin naming another practice does not reach its source', async () => {
    signInAs('admin', { platform: true });
    expect((await request(app).get(`/api/referral-sources/4?practiceId=${OTHER}`)).status).toBe(404);
    expect((await request(app).patch(`/api/referral-sources/4?practiceId=${OTHER}`).send({ name: 'x' })).status).toBe(404);
    expect((await request(app).delete(`/api/referral-sources/4?practiceId=${OTHER}`)).status).toBe(404);
    expectNothingWritten();
  });
});

// ---------------------------------------------------------------- referrals

const REFERRAL_ROUTES: Array<[string, string, any]> = [
  ['get', '', undefined],
  ['patch', '', { notes: 'x' }],
  ['post', '/status', { status: 'completed' }],
  ['get', '/communications', undefined],
  ['post', '/communications', { type: 'phone', direction: 'outbound', content: 'x' }],
];
const callReferral = (method: string, id: string, suffix: string, body: any, query = '') => {
  const req = (request(app) as any)[method](`/api/referrals/${id}${suffix}${query}`);
  return body === undefined ? req : req.send(body);
};

describe('referrals by id', () => {
  it.each(ROLES)("%s gets the same 404 for another practice's referral as for a missing or malformed id, on every route", async (role) => {
    signInAs(role);
    for (const [method, suffix, body] of REFERRAL_ROUTES) {
      for (const id of ['31', '999', 'abc']) {
        const res = await callReferral(method, id, suffix, body);
        expect(res.status, `${method} ${suffix} ${id}`).toBe(404);
        expect(res.body, `${method} ${suffix} ${id}`).toEqual({ message: 'Referral not found' });
      }
    }
    expectNothingWritten();
    expect(mockStorage.getReferralWithDetails).not.toHaveBeenCalled();
    expect(mockStorage.getReferralCommunications).not.toHaveBeenCalled();
  });

  it('a practice named in the request does not widen anyone, a platform admin included', async () => {
    signInAs('admin', { platform: true });
    for (const [method, suffix, body] of REFERRAL_ROUTES) {
      const res = await callReferral(method, '31', suffix, body, `?practiceId=${OTHER}`);
      expect(res.status, `${method} ${suffix}`).toBe(404);
    }
    expectNothingWritten();
  });

  it('an account with no practice is refused before the referral is read', async () => {
    signInAs('admin', { practiceId: null, platform: true });
    for (const [method, suffix, body] of REFERRAL_ROUTES) {
      const res = await callReferral(method, '30', suffix, body);
      expect(res.status).toBe(403);
      expect(res.body).toEqual(NO_PRACTICE);
    }
    expect(mockStorage.getReferral).not.toHaveBeenCalled();
  });

  it.each(ROLES)('%s reads and updates a referral of their own practice and its communications', async (role) => {
    signInAs(role);
    const got = await callReferral('get', '30', '', undefined);
    expect(got.status).toBe(200);
    expect(got.body.referral.id).toBe(30);
    expect(got.body.source).toEqual({ id: 3, practiceId: OWN, name: 'Own source' });

    expect((await callReferral('patch', '30', '', { notes: 'n', referralSourceId: 3, appointmentId: 40 })).status).toBe(200);
    expect(mockStorage.updateReferral).toHaveBeenCalledWith(30, { notes: 'n', referralSourceId: 3, appointmentId: 40 });
    expect((await callReferral('post', '30', '/status', { status: 'completed' })).status).toBe(200);
    expect(mockStorage.updateReferralStatus).toHaveBeenCalledWith(30, 'completed', 'u1');
    expect((await callReferral('get', '30', '/communications', undefined)).body).toHaveLength(1);
    expect((await callReferral('post', '30', '/communications', { type: 'phone', direction: 'outbound', referralId: 31 })).status).toBe(201);
    expect(mockStorage.createReferralCommunication).toHaveBeenCalledWith(expect.objectContaining({ referralId: 30 }));
  });

  it("an own referral that points at another practice's source does not show that source", async () => {
    const res = await callReferral('get', '32', '', undefined);
    expect(res.status).toBe(200);
    expect(res.body.referral.id).toBe(32);
    expect(res.body.source).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('Their source');
  });

  it.each([
    ["another practice's referral source", { referralSourceId: 4 }, 'Referral source not found'],
    ['a referral source that does not exist', { referralSourceId: 999 }, 'Referral source not found'],
    ["another practice's appointment", { appointmentId: 41 }, 'Appointment not found'],
    ['a malformed appointment id', { appointmentId: 'abc' }, 'Appointment not found'],
  ])('an update that points at %s is answered 404 and nothing is written', async (_what, body, message) => {
    const res = await callReferral('patch', '30', '', { notes: 'n', ...body });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message });
    expect(mockStorage.updateReferral).not.toHaveBeenCalled();
  });

  it('an update cannot change the patient', async () => {
    const res = await callReferral('patch', '30', '', { notes: 'n', patientId: 80 });
    expect(res.status).toBe(200);
    expect(mockStorage.updateReferral).toHaveBeenCalledWith(30, { notes: 'n' });
  });
});

describe('creating a referral', () => {
  const BASE = { direction: 'incoming', referralDate: '2026-12-01', reason: 'synthetic' };

  it.each([...ROLES, 'platform admin'])("a referral created by a %s is filed under the caller's practice, whatever the request names", async (role) => {
    signInAs(role === 'platform admin' ? 'admin' : role, { platform: role === 'platform admin' });
    const res = await request(app).post(`/api/referrals?practiceId=${OTHER}`).send({ ...BASE, practiceId: OTHER, patientId: 70, referralSourceId: 3, appointmentId: 40 });
    expect(res.status).toBe(201);
    expect(mockStorage.createReferral).toHaveBeenCalledWith({ ...BASE, practiceId: OWN, patientId: 70, referralSourceId: 3, appointmentId: 40 });

    const bare = await request(app).post('/api/referrals').send(BASE);
    expect(bare.status).toBe(201);
    expect(mockStorage.createReferral).toHaveBeenLastCalledWith({ ...BASE, practiceId: OWN });
  });

  it.each([
    ["another practice's patient", { patientId: 80 }, 'Patient not found'],
    ['a patient that does not exist', { patientId: 999 }, 'Patient not found'],
    ['a malformed patient id', { patientId: 'abc' }, 'Patient not found'],
    ["another practice's referral source", { referralSourceId: 4 }, 'Referral source not found'],
    ["another practice's appointment", { appointmentId: 41 }, 'Appointment not found'],
  ])('one that points at %s is answered 404 and nothing is written', async (_what, body, message) => {
    for (const role of ROLES) {
      signInAs(role);
      const res = await request(app).post('/api/referrals').send({ ...BASE, ...body });
      expect(res.status, role).toBe(404);
      expect(res.body).toEqual({ message });
    }
    signInAs('admin', { platform: true });
    expect((await request(app).post(`/api/referrals?practiceId=${OTHER}`).send({ ...BASE, practiceId: OTHER, ...body })).status).toBe(404);
    expect(mockStorage.createReferral).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- survey assignment

describe('assigning a survey', () => {
  it.each(ROLES)('%s assigns to patients of their own practice, once each', async (role) => {
    signInAs(role);
    const res = await request(app).post('/api/surveys/assign').send({ surveyTemplateId: 42, patientIds: [70, '71', 70] });
    expect(res.status).toBe(201);
    expect(fakeDb.inserted.map((r) => [r.patientId, r.practiceId])).toEqual([[70, OWN], [71, OWN]]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((sendEmail.mock.calls[0] as any[])[0].to).toBe('own@synthetic.test');
  });

  it.each(ROLES)("%s naming another practice's patient, alone or among their own, assigns nothing and contacts nobody", async (role) => {
    signInAs(role);
    for (const patientIds of [[80], [70, 80], [80, 70], [999], ['abc'], [70, null]]) {
      const res = await request(app).post('/api/surveys/assign').send({ surveyTemplateId: 42, patientIds });
      expect(res.status, JSON.stringify(patientIds)).toBe(404);
      expect(res.body).toEqual({ message: 'Patient not found' });
    }
    expect(fakeDb.inserted).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('a practice named in the request does not widen anyone, a platform admin included', async () => {
    signInAs('admin', { platform: true });
    const res = await request(app).post(`/api/surveys/assign?practiceId=${OTHER}`).send({ surveyTemplateId: 42, patientIds: [80], practiceId: OTHER });
    expect(res.status).toBe(404);
    expect(fakeDb.inserted).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('the required-field answer is unchanged, and an account with no practice is refused first', async () => {
    expect((await request(app).post('/api/surveys/assign').send({ surveyTemplateId: 42, patientIds: [] })).status).toBe(400);

    signInAs('admin', { practiceId: null, platform: true });
    const res = await request(app).post('/api/surveys/assign').send({ surveyTemplateId: 42, patientIds: [70] });
    expect(res.status).toBe(403);
    expect(res.body).toEqual(NO_PRACTICE);
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });
});
