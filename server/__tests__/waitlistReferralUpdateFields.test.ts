/**
 * What a new waitlist entry, referral source or referral may carry, and what
 * an update to one may change (routes/waitlist.ts, routes/referrals.ts): a
 * named list of fields, and nothing else the request body carries.
 *
 * Storage is mocked; each case looks at exactly what the route hands to the
 * storage create or update. The same routes run against a real database in
 * consentAndRightsRoutesScope.integration.test.ts.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;
const ROLES = ['therapist', 'billing', 'admin'] as const;

const { mockStorage, authCtx } = vi.hoisted(() => ({
  authCtx: { role: 'therapist', practiceId: 22 as number | null },
  mockStorage: {
    getUser: vi.fn(),
    getPatient: vi.fn(),
    getAppointment: vi.fn(),
    getWaitlistEntry: vi.fn(),
    createWaitlistEntry: vi.fn(),
    updateWaitlistEntry: vi.fn(),
    getReferralSource: vi.fn(),
    createReferralSource: vi.fn(),
    updateReferralSource: vi.fn(),
    getReferral: vi.fn(),
    createReferral: vi.fn(),
    updateReferral: vi.fn(),
    updateReferralStatus: vi.fn(),
    createReferralCommunication: vi.fn(),
  },
}));

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: {}, getDb: async () => ({}) }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../email', () => ({ isEmailConfigured: () => false }));
vi.mock('../services/smsService', () => ({ isSMSConfigured: () => false, sendSMS: vi.fn() }));
vi.mock('../services/emailService', () => ({ sendEmail: vi.fn() }));
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', claims: { sub: 'u1' } };
    req.userPracticeId = authCtx.practiceId;
    req.userRole = authCtx.role;
    next();
  },
}));

import waitlistRouter from '../routes/waitlist';
import referralsRouter from '../routes/referrals';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', waitlistRouter);
  app.use('/api', referralsRouter);
  return app;
}

/** Fields no update may carry through, for any of the three records. */
const NEVER = {
  id: 999, practiceId: OTHER, practice_id: OTHER, patientId: 80, patient_id: 80,
  createdAt: '2001-01-01T00:00:00Z', updatedAt: '2001-01-01T00:00:00Z', notAColumn: 'x',
};
const handedTo = (fn: any) => fn.mock.calls[fn.mock.calls.length - 1][1];
const created = (fn: any) => fn.mock.calls[fn.mock.calls.length - 1][0];
/** Every field of a referral that staff may set. */
const REFERRAL_FIELDS = {
  direction: 'outgoing', referralSourceId: 3, externalProviderName: 'Syn Provider', externalProviderOrg: 'Syn Org',
  externalProviderPhone: '555-0102', externalProviderFax: '555-0103', externalProviderEmail: 'provider@synthetic.test',
  referralDate: '2027-01-04', receivedDate: '2027-01-05', reason: 'synthetic reason', diagnosisCodes: [{ code: 'F84.0', description: 'synthetic' }],
  urgency: 'urgent', status: 'contacted', referredToSpecialty: 'OT', referralLetterSent: true, firstContactDate: '2027-01-06',
  firstAppointmentDate: '2027-01-07', appointmentId: 60, authorizationRequired: true, authorizationNumber: 'SYN-1',
  authorizationStatus: 'pending', followUpRequired: true, followUpDate: '2027-02-01', followUpCompleted: false,
  followUpNotes: 'synthetic follow up', notes: 'synthetic', internalNotes: 'synthetic internal',
};

let app: Express;

beforeEach(() => {
  for (const fn of Object.values(mockStorage)) fn.mockReset();
  authCtx.role = 'therapist';
  authCtx.practiceId = OWN;
  mockStorage.getWaitlistEntry.mockImplementation(async (id: number) =>
    id === 7 ? { id: 7, practiceId: OWN, patientId: 5, status: 'offered' } : id === 8 ? { id: 8, practiceId: OTHER, patientId: 80, status: 'waiting' } : undefined);
  mockStorage.updateWaitlistEntry.mockImplementation(async (id: number, updates: any) => ({ id, practiceId: OWN, ...updates }));
  mockStorage.getReferralSource.mockImplementation(async (id: number) =>
    id === 3 ? { id: 3, practiceId: OWN, name: 'Own source' } : id === 4 ? { id: 4, practiceId: OTHER, name: 'Their source' } : undefined);
  mockStorage.updateReferralSource.mockImplementation(async (id: number, updates: any) => ({ id, practiceId: OWN, ...updates }));
  mockStorage.getReferral.mockImplementation(async (id: number) => (id === 6 ? { id: 6, practiceId: OWN, patientId: 5, status: 'pending' } : undefined));
  mockStorage.updateReferral.mockImplementation(async (id: number, updates: any) => ({ id, practiceId: OWN, ...updates }));
  mockStorage.getAppointment.mockImplementation(async (id: number) => (id === 60 ? { id: 60, practiceId: OWN } : id === 61 ? { id: 61, practiceId: OTHER } : undefined));
  mockStorage.getUser.mockImplementation(async (id: string) =>
    id === 'own-therapist' ? { id, practiceId: OWN, role: 'therapist' } : id === 'their-therapist' ? { id, practiceId: OTHER, role: 'therapist' } : undefined);
  mockStorage.getPatient.mockImplementation(async (id: number) => (id === 5 ? { id: 5, practiceId: OWN } : id === 80 ? { id: 80, practiceId: OTHER } : undefined));
  mockStorage.createWaitlistEntry.mockImplementation(async (data: any) => ({ id: 70, ...data }));
  mockStorage.createReferralSource.mockImplementation(async (data: any) => ({ id: 30, ...data }));
  mockStorage.createReferral.mockImplementation(async (data: any) => ({ id: 60, ...data }));
  mockStorage.updateReferralStatus.mockImplementation(async (id: number, status: string) => ({ id, practiceId: OWN, status }));
  mockStorage.createReferralCommunication.mockImplementation(async (data: any) => ({ id: 90, ...data }));
  app = buildApp();
});

// ---------------------------------------------------------------- waitlist

describe.each(['put', 'patch'] as const)('%s /api/waitlist/:id', (method) => {
  const send = (body: any, id: number | string = 7) => (request(app) as any)[method](`/api/waitlist/${id}`).send(body);

  it.each(ROLES)('%s may change what the patient asked for and how it is ranked', async (role) => {
    authCtx.role = role;
    const wanted = {
      preferredDays: ['monday', 'friday'], preferredTimeStart: '09:00', preferredTimeEnd: '12:00', appointmentType: 'follow up',
      priority: 3, reason: 'synthetic reason', notes: 'synthetic note',
    };
    const res = await send(wanted);
    expect(res.status).toBe(200);
    expect(mockStorage.updateWaitlistEntry).toHaveBeenCalledTimes(1);
    expect(mockStorage.updateWaitlistEntry.mock.calls[0][0]).toBe(7);
    expect(handedTo(mockStorage.updateWaitlistEntry)).toEqual(wanted);
  });

  it('nothing else in the body reaches the record: not its identity, and not the offer, notification or scheduling fields', async () => {
    const res = await send({
      ...NEVER, priority: 2,
      offeredAt: '2027-01-01T00:00:00Z', offeredSlot: { date: '2030-01-01', startTime: '10:00', endTime: '11:00' }, respondBy: '2030-01-01T00:00:00Z',
      notifiedAt: '2027-01-01T00:00:00Z', notifiedSlot: { date: '2030-01-01', time: '10:00' }, scheduledAppointmentId: 61,
    });
    expect(res.status).toBe(200);
    expect(handedTo(mockStorage.updateWaitlistEntry)).toEqual({ priority: 2 });
  });

  it('a body with nothing that may change, or that is not an object, changes nothing', async () => {
    for (const body of [NEVER, { scheduledAppointmentId: 61 }, ['priority', 9], {}]) {
      mockStorage.updateWaitlistEntry.mockClear();
      const res = await send(body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(handedTo(mockStorage.updateWaitlistEntry), JSON.stringify(body)).toEqual({});
    }
  });

  it('the expiry is stored as a date; one that is not a date is refused and nothing is written', async () => {
    expect((await send({ expiresAt: '2027-03-01T00:00:00Z' })).status).toBe(200);
    expect(handedTo(mockStorage.updateWaitlistEntry)).toEqual({ expiresAt: new Date('2027-03-01T00:00:00Z') });
    expect((await send({ expiresAt: null })).status).toBe(200);
    expect(handedTo(mockStorage.updateWaitlistEntry)).toEqual({ expiresAt: null });

    mockStorage.updateWaitlistEntry.mockClear();
    for (const expiresAt of ['not a date', { $gt: 0 }, true]) {
      const bad = await send({ expiresAt, priority: 4 });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ message: 'expiresAt is not a valid date' });
    }
    expect(mockStorage.updateWaitlistEntry).not.toHaveBeenCalled();
  });

  it('staff set the statuses that are theirs to set; the others belong to the offer, accept, decline and schedule actions', async () => {
    for (const status of ['waiting', 'cancelled']) {
      expect((await send({ status })).status, status).toBe(200);
      expect(handedTo(mockStorage.updateWaitlistEntry), status).toEqual({ status });
    }
    // Sending back the status the entry already has is not a change.
    expect((await send({ status: 'offered', priority: 1 })).status).toBe(200);
    expect(handedTo(mockStorage.updateWaitlistEntry)).toEqual({ priority: 1 });

    mockStorage.updateWaitlistEntry.mockClear();
    for (const status of ['scheduled', 'pending_confirmation', 'expired', 'anything', '', null, 5, ['waiting']]) {
      const res = await send({ status, priority: 4 });
      expect(res.status, String(status)).toBe(400);
      expect(res.body.message, String(status)).toMatch(/offer, accept, decline and schedule/);
    }
    expect(mockStorage.updateWaitlistEntry).not.toHaveBeenCalled();
  });

  it("the preferred therapist is a member of the caller's practice, or nobody", async () => {
    expect((await send({ therapistId: 'own-therapist' })).status).toBe(200);
    expect(handedTo(mockStorage.updateWaitlistEntry)).toEqual({ therapistId: 'own-therapist' });
    for (const cleared of [null, '']) {
      expect((await send({ therapistId: cleared })).status).toBe(200);
      expect(handedTo(mockStorage.updateWaitlistEntry)).toEqual({ therapistId: null });
    }

    mockStorage.updateWaitlistEntry.mockClear();
    const missing = await send({ therapistId: 'no-such-user', priority: 4 });
    expect(missing.status).toBe(404);
    for (const therapistId of ['their-therapist', 7, { id: 'own-therapist' }, ['own-therapist'], true]) {
      const res = await send({ therapistId, priority: 4 });
      expect(res.status, JSON.stringify(therapistId)).toBe(404);
      expect(res.body, JSON.stringify(therapistId)).toEqual(missing.body);
    }
    expect(mockStorage.updateWaitlistEntry).not.toHaveBeenCalled();
  });

  it("another practice's entry is still not found, before anything in the body is looked at", async () => {
    for (const id of [8, 999, 'abc']) {
      const res = await send({ priority: 1, therapistId: 'their-therapist', status: 'scheduled', expiresAt: 'nope' }, id);
      expect(res.status, String(id)).toBe(404);
      expect(res.body).toEqual({ message: 'Waitlist entry not found' });
    }
    expect(mockStorage.getUser).not.toHaveBeenCalled();
    expect(mockStorage.updateWaitlistEntry).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- referral sources

describe('PATCH /api/referral-sources/:id', () => {
  const DESCRIPTIVE = {
    type: 'provider', name: 'Renamed', organization: 'Synthetic Org', specialty: 'OT', email: 'source@synthetic.test', phone: '555-0100',
    fax: '555-0101', address: '1 Synthetic Way', npi: '1234567890', credentials: 'MD', notes: 'synthetic', isActive: false,
  };

  it.each(ROLES)('%s may change its descriptive fields, and nothing else in the body reaches the record', async (role) => {
    authCtx.role = role;
    const res = await request(app).patch('/api/referral-sources/3').send({ ...NEVER, ...DESCRIPTIVE });
    expect(res.status).toBe(200);
    expect(mockStorage.updateReferralSource).toHaveBeenCalledTimes(1);
    expect(mockStorage.updateReferralSource.mock.calls[0][0]).toBe(3);
    expect(handedTo(mockStorage.updateReferralSource)).toEqual(DESCRIPTIVE);
  });

  it('a body with nothing that may change, or that is not an object, changes nothing', async () => {
    for (const body of [NEVER, ['name', 'x'], {}]) {
      const res = await request(app).patch('/api/referral-sources/3').send(body);
      expect(res.status).toBe(200);
      expect(handedTo(mockStorage.updateReferralSource)).toEqual({});
    }
  });

  it("another practice's source is still not found", async () => {
    expect((await request(app).patch('/api/referral-sources/4').send(DESCRIPTIVE)).status).toBe(404);
    expect(mockStorage.updateReferralSource).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- referrals

describe('PATCH /api/referrals/:id', () => {
  const CHANGEABLE = REFERRAL_FIELDS;

  it.each(ROLES)('%s may change the referral itself, and nothing else in the body reaches the record', async (role) => {
    authCtx.role = role;
    const res = await request(app).patch('/api/referrals/6').send({
      ...NEVER, ...CHANGEABLE, statusUpdatedBy: 'their-therapist', statusUpdatedAt: '2001-01-01T00:00:00Z',
    });
    expect(res.status).toBe(200);
    expect(mockStorage.updateReferral).toHaveBeenCalledTimes(1);
    expect(mockStorage.updateReferral.mock.calls[0][0]).toBe(6);
    expect(handedTo(mockStorage.updateReferral)).toEqual(CHANGEABLE);
    // The patient named in the body was dropped, not looked up.
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });

  it('who last changed the status, and when, is not taken from the body', async () => {
    for (const body of [{ statusUpdatedBy: 'own-therapist' }, { statusUpdatedBy: 'their-therapist', statusUpdatedAt: '2001-01-01T00:00:00Z' }, NEVER]) {
      const res = await request(app).patch('/api/referrals/6').send(body);
      expect(res.status).toBe(200);
      expect(handedTo(mockStorage.updateReferral)).toEqual({});
    }
  });

  it('the day the letter was sent is stored as a date; one that is not a date is refused and nothing is written', async () => {
    expect((await request(app).patch('/api/referrals/6').send({ referralLetterSentAt: '2027-02-01T10:00:00Z' })).status).toBe(200);
    expect(handedTo(mockStorage.updateReferral)).toEqual({ referralLetterSentAt: new Date('2027-02-01T10:00:00Z') });

    mockStorage.updateReferral.mockClear();
    const bad = await request(app).patch('/api/referrals/6').send({ referralLetterSentAt: 'nope', notes: 'n' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ message: 'referralLetterSentAt is not a valid date' });
    expect(mockStorage.updateReferral).not.toHaveBeenCalled();
  });

  it("a source or appointment of another practice is still refused, and a missing or another practice's referral is still not found", async () => {
    expect((await request(app).patch('/api/referrals/6').send({ notes: 'n', referralSourceId: 4 })).status).toBe(404);
    expect((await request(app).patch('/api/referrals/6').send({ notes: 'n', appointmentId: 61 })).status).toBe(404);
    expect((await request(app).patch('/api/referrals/999').send(CHANGEABLE)).status).toBe(404);
    expect(mockStorage.updateReferral).not.toHaveBeenCalled();
  });
});

// ----------------------------------------------------------------- creates

describe('POST /api/waitlist', () => {
  const OFFER = {
    offeredAt: '2027-01-01T00:00:00Z', offeredSlot: { date: '2030-01-01', startTime: '10:00', endTime: '11:00' }, respondBy: '2030-01-01T00:00:00Z',
    notifiedAt: '2027-01-01T00:00:00Z', notifiedSlot: { date: '2030-01-01', time: '10:00' }, scheduledAppointmentId: 61,
  };

  it.each(ROLES)('%s may file what the patient asked for and how it is ranked', async (role) => {
    authCtx.role = role;
    const wanted = {
      therapistId: 'own-therapist', preferredDays: ['monday', 'friday'], preferredTimeStart: '09:00', preferredTimeEnd: '12:00',
      appointmentType: 'follow up', priority: 3, reason: 'synthetic reason', notes: 'synthetic note',
    };
    const res = await request(app).post('/api/waitlist').send({ patientId: 5, ...wanted });
    expect(res.status).toBe(201);
    expect(mockStorage.createWaitlistEntry).toHaveBeenCalledTimes(1);
    expect(created(mockStorage.createWaitlistEntry)).toEqual({ ...wanted, patientId: 5, practiceId: OWN });
  });

  it('nothing else in the body reaches the new record: not an id or dates of its own, and not the offer, notification or scheduling fields', async () => {
    const res = await request(app).post('/api/waitlist').send({ ...NEVER, ...OFFER, patientId: 5, patient_id: 80, priority: 2 });
    expect(res.status).toBe(201);
    expect(created(mockStorage.createWaitlistEntry)).toEqual({ priority: 2, patientId: 5, practiceId: OWN });
  });

  it('a new entry starts as waiting: any other status is refused and nothing is filed', async () => {
    expect((await request(app).post('/api/waitlist').send({ patientId: 5, status: 'waiting' })).status).toBe(201);
    expect(created(mockStorage.createWaitlistEntry)).toEqual({ patientId: 5, practiceId: OWN });

    mockStorage.createWaitlistEntry.mockClear();
    for (const status of ['offered', 'pending_confirmation', 'scheduled', 'expired', 'cancelled']) {
      const res = await request(app).post('/api/waitlist').send({ patientId: 5, status, ...OFFER });
      expect(res.status, status).toBe(400);
    }
    expect(mockStorage.createWaitlistEntry).not.toHaveBeenCalled();
  });

  it("the preferred therapist is a member of the caller's practice, or nobody", async () => {
    const missing = await request(app).post('/api/waitlist').send({ patientId: 5, therapistId: 'no-such-user' });
    const foreign = await request(app).post('/api/waitlist').send({ patientId: 5, therapistId: 'their-therapist' });
    expect(missing.status).toBe(404);
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect((await request(app).post('/api/waitlist').send({ patientId: 5, therapistId: { id: 'own-therapist' } })).status).toBe(404);
    expect(mockStorage.createWaitlistEntry).not.toHaveBeenCalled();

    expect((await request(app).post('/api/waitlist').send({ patientId: 5, therapistId: '' })).status).toBe(201);
    expect(created(mockStorage.createWaitlistEntry)).toEqual({ therapistId: null, patientId: 5, practiceId: OWN });
  });

  it('the expiry is stored as a date; one that is not a date is refused and nothing is filed', async () => {
    expect((await request(app).post('/api/waitlist').send({ patientId: 5, expiresAt: '2027-03-01T00:00:00Z' })).status).toBe(201);
    expect(created(mockStorage.createWaitlistEntry)).toEqual({ expiresAt: new Date('2027-03-01T00:00:00Z'), patientId: 5, practiceId: OWN });

    mockStorage.createWaitlistEntry.mockClear();
    const bad = await request(app).post('/api/waitlist').send({ patientId: 5, expiresAt: 'nope' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ message: 'expiresAt is not a valid date' });
    expect(mockStorage.createWaitlistEntry).not.toHaveBeenCalled();
  });

  it("a missing patient, or another practice's, is still not found before anything else in the body is looked at", async () => {
    for (const patientId of [80, 999, undefined, 'x']) {
      const res = await request(app).post('/api/waitlist').send({ patientId, status: 'scheduled', therapistId: 'their-therapist', expiresAt: 'nope' });
      expect(res.status, String(patientId)).toBe(404);
      expect(res.body).toEqual({ message: 'Patient not found' });
    }
    expect(mockStorage.getUser).not.toHaveBeenCalled();
    expect(mockStorage.createWaitlistEntry).not.toHaveBeenCalled();
  });
});

describe('POST /api/referral-sources', () => {
  const DESCRIPTIVE = {
    type: 'provider', name: 'Syn Source', organization: 'Syn Org', specialty: 'OT', email: 'source@synthetic.test', phone: '555-0100',
    fax: '555-0101', address: '1 Synthetic Way', npi: '1234567893', credentials: 'MD', notes: 'synthetic', isActive: false,
  };

  it.each(ROLES)("%s may file a source's descriptive fields, and nothing else in the body reaches the new record", async (role) => {
    authCtx.role = role;
    const res = await request(app).post('/api/referral-sources').send({ ...NEVER, ...DESCRIPTIVE });
    expect(res.status).toBe(201);
    expect(mockStorage.createReferralSource).toHaveBeenCalledTimes(1);
    expect(created(mockStorage.createReferralSource)).toEqual({ ...DESCRIPTIVE, practiceId: OWN });
  });

  it('a body that is not an object, or lacks type or name, is a 400 and nothing is filed', async () => {
    for (const body of [['name', 'x'], {}, { type: 'provider' }, { name: 'Synthetic Clinic' }, { type: '', name: 'x' }, { type: 'provider', name: '   ' }, { type: 12, name: 'x' }, { type: 'provider', name: 'n'.repeat(256) }]) {
      const res = await request(app).post('/api/referral-sources').send(body);
      expect(res.status, JSON.stringify(body).slice(0, 50)).toBe(400);
      expect(res.body).toEqual({ message: 'type and name are required, and name is at most 255 characters' });
    }
    expect(mockStorage.createReferralSource).not.toHaveBeenCalled();
    expect((await request(app).post('/api/referral-sources').send({ type: 'provider', name: 'n'.repeat(255) })).status).toBe(201);
  });
});

describe('POST /api/referrals', () => {
  it.each(ROLES)('%s may file the referral itself and its patient, and nothing else in the body reaches the new record', async (role) => {
    authCtx.role = role;
    const res = await request(app).post('/api/referrals').send({
      ...NEVER, ...REFERRAL_FIELDS, patientId: 5, patient_id: 80, statusUpdatedBy: 'their-therapist', statusUpdatedAt: '2001-01-01T00:00:00Z',
    });
    expect(res.status).toBe(201);
    expect(mockStorage.createReferral).toHaveBeenCalledTimes(1);
    expect(created(mockStorage.createReferral)).toEqual({ ...REFERRAL_FIELDS, patientId: 5, practiceId: OWN });
  });

  it('who last changed the status, and when, is not taken from the body', async () => {
    for (const extra of [{ statusUpdatedBy: 'own-therapist' }, { statusUpdatedBy: 'their-therapist', statusUpdatedAt: '2001-01-01T00:00:00Z' }]) {
      const res = await request(app).post('/api/referrals').send({ direction: 'incoming', reason: 'synthetic', referralDate: '2027-02-01', ...extra });
      expect(res.status).toBe(201);
      expect(created(mockStorage.createReferral)).toEqual({ direction: 'incoming', reason: 'synthetic', referralDate: '2027-02-01', practiceId: OWN });
    }
  });

  it('the day the letter was sent is stored as a date; one that is not a date is refused and nothing is filed', async () => {
    const REQUIRED = { direction: 'outgoing', reason: 'synthetic', referralDate: '2027-02-01' };
    expect((await request(app).post('/api/referrals').send({ ...REQUIRED, referralLetterSentAt: '2027-02-01T10:00:00Z' })).status).toBe(201);
    expect(created(mockStorage.createReferral)).toEqual({ ...REQUIRED, referralLetterSentAt: new Date('2027-02-01T10:00:00Z'), practiceId: OWN });

    mockStorage.createReferral.mockClear();
    const bad = await request(app).post('/api/referrals').send({ ...REQUIRED, referralLetterSentAt: 'nope' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ message: 'referralLetterSentAt is not a valid date' });
    expect(mockStorage.createReferral).not.toHaveBeenCalled();
  });

  it('a body missing direction, referralDate or reason is a 400, and a referralDate that is not a date is a 400; nothing is filed', async () => {
    const ok = { direction: 'incoming', reason: 'synthetic', referralDate: '2027-02-01' };
    for (const drop of ['direction', 'reason', 'referralDate']) {
      const body: any = { ...ok };
      delete body[drop];
      const res = await request(app).post('/api/referrals').send(body);
      expect(res.status, drop).toBe(400);
      expect(res.body).toEqual({ message: 'direction, referralDate and reason are required' });
    }
    for (const body of [{}, ['direction'], { ...ok, reason: '  ' }, { ...ok, direction: 5 }]) {
      expect((await request(app).post('/api/referrals').send(body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
    for (const referralDate of ['nope', '2027-13-45', '02/01/2027', '2027-02']) {
      const res = await request(app).post('/api/referrals').send({ ...ok, referralDate });
      expect(res.status, referralDate).toBe(400);
      expect(res.body).toEqual({ message: 'referralDate is not a valid date' });
    }
    expect(mockStorage.createReferral).not.toHaveBeenCalled();
  });

  it('a patient, source or appointment of another practice is still refused and nothing is filed', async () => {
    expect((await request(app).post('/api/referrals').send({ ...REFERRAL_FIELDS, patientId: 80 })).status).toBe(404);
    expect((await request(app).post('/api/referrals').send({ ...REFERRAL_FIELDS, patientId: 5, referralSourceId: 4 })).status).toBe(404);
    expect((await request(app).post('/api/referrals').send({ ...REFERRAL_FIELDS, patientId: 5, appointmentId: 61 })).status).toBe(404);
    expect(mockStorage.createReferral).not.toHaveBeenCalled();
  });
});

// ------------------------------------------- referral status, communications

describe('POST /api/referrals/:id/status', () => {
  it('the change is recorded as made by the signed-in user, whoever the body names', async () => {
    const res = await request(app).post('/api/referrals/6/status').send({ status: 'contacted', userId: 'their-therapist', statusUpdatedBy: 'their-therapist' });
    expect(res.status).toBe(200);
    expect(mockStorage.updateReferralStatus.mock.calls).toEqual([[6, 'contacted', 'u1']]);
  });
});

describe('POST /api/referrals/:id/communications', () => {
  const NOTE = {
    type: 'phone', direction: 'outbound', subject: 'synthetic subject', content: 'synthetic call note',
    attachments: [{ name: 'synthetic.pdf', url: 'https://files.synthetic.test/1', type: 'application/pdf' }],
  };

  it.each(ROLES)('%s files a communication on a referral of their own practice, as themselves, and nothing else in the body reaches the record', async (role) => {
    authCtx.role = role;
    const res = await request(app).post('/api/referrals/6/communications').send({ ...NEVER, ...NOTE, referralId: 31, referral_id: 31, sentBy: 'their-therapist', sent_by: 'their-therapist' });
    expect(res.status).toBe(201);
    expect(mockStorage.createReferralCommunication).toHaveBeenCalledTimes(1);
    expect(created(mockStorage.createReferralCommunication)).toEqual({ ...NOTE, referralId: 6, sentBy: 'u1' });
  });

  it('when it was sent or received is stored as a date; one that is not a date is refused and nothing is filed', async () => {
    const ok = await request(app).post('/api/referrals/6/communications').send({ type: 'fax', direction: 'inbound', sentAt: '2027-02-01T10:00:00Z', receivedAt: '2027-02-02T10:00:00Z' });
    expect(ok.status).toBe(201);
    expect(created(mockStorage.createReferralCommunication)).toEqual({
      type: 'fax', direction: 'inbound', sentAt: new Date('2027-02-01T10:00:00Z'), receivedAt: new Date('2027-02-02T10:00:00Z'), referralId: 6, sentBy: 'u1',
    });

    mockStorage.createReferralCommunication.mockClear();
    const bad = await request(app).post('/api/referrals/6/communications').send({ type: 'fax', direction: 'inbound', sentAt: 'nope' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ message: 'sentAt is not a valid date' });
    expect(mockStorage.createReferralCommunication).not.toHaveBeenCalled();
  });

  it('a communication with no type or no direction is refused and nothing is filed', async () => {
    for (const body of [{}, { type: 'phone' }, { direction: 'outbound' }, { type: '', direction: 'outbound' }, ['type', 'phone']]) {
      const res = await request(app).post('/api/referrals/6/communications').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body).toEqual({ message: 'type and direction are required' });
    }
    expect(mockStorage.createReferralCommunication).not.toHaveBeenCalled();
  });

  it('a subject at the column limit is stored; a longer one, or one that is not text, is a 400 and nothing is filed', async () => {
    const ok = await request(app).post('/api/referrals/6/communications').send({ ...NOTE, subject: 's'.repeat(255) });
    expect(ok.status).toBe(201);
    expect(created(mockStorage.createReferralCommunication).subject).toBe('s'.repeat(255));
    mockStorage.createReferralCommunication.mockClear();
    for (const subject of ['s'.repeat(256), 's'.repeat(100_000), 12, { a: 1 }, ['x']]) {
      const res = await request(app).post('/api/referrals/6/communications').send({ ...NOTE, subject });
      expect(res.status, String(subject).slice(0, 20)).toBe(400);
      expect(res.body.error).toBe('invalid_communication');
    }
    expect(mockStorage.createReferralCommunication).not.toHaveBeenCalled();
  });

  it('attachments are a short list of {name, url, type} with an http(s) url; anything else is a 400 and nothing is filed', async () => {
    const ok = await request(app).post('/api/referrals/6/communications').send({ ...NOTE, attachments: [{ name: 'a.pdf', url: 'http://files.synthetic.test/a', type: 'application/pdf', extra: 'dropped' }] });
    expect(ok.status).toBe(201);
    expect(created(mockStorage.createReferralCommunication).attachments).toEqual([{ name: 'a.pdf', url: 'http://files.synthetic.test/a', type: 'application/pdf' }]);
    mockStorage.createReferralCommunication.mockClear();
    const one = { name: 'a.pdf', url: 'https://files.synthetic.test/a' };
    const bad: unknown[] = [
      'not a list', { name: 'a', url: 'https://x.test' }, Array(21).fill(one),
      [{ url: 'https://x.test' }], [{ name: 'a' }], [{ name: '', url: 'https://x.test' }],
      [{ name: 'n'.repeat(256), url: 'https://x.test' }], [{ name: 'a', url: 'javascript:alert(1)' }],
      [{ name: 'a', url: 'file:///etc/passwd' }], [{ name: 'a', url: 'not a url' }],
      [{ name: 'a', url: 'https://x.test/' + 'p'.repeat(2100) }], ['a.pdf'], [null],
    ];
    for (const attachments of bad) {
      const res = await request(app).post('/api/referrals/6/communications').send({ ...NOTE, attachments });
      expect(res.status, JSON.stringify(attachments).slice(0, 60)).toBe(400);
      expect(res.body.error).toBe('invalid_communication');
    }
    expect(mockStorage.createReferralCommunication).not.toHaveBeenCalled();
  });

  it('a communication with no subject and no attachments, or with both null, is accepted', async () => {
    expect((await request(app).post('/api/referrals/6/communications').send({ type: 'phone', direction: 'inbound' })).status).toBe(201);
    expect((await request(app).post('/api/referrals/6/communications').send({ type: 'phone', direction: 'inbound', subject: null, attachments: null })).status).toBe(201);
  });

  it("a missing referral, or another practice's, is still not found", async () => {
    expect((await request(app).post('/api/referrals/999/communications').send(NOTE)).status).toBe(404);
    expect(mockStorage.createReferralCommunication).not.toHaveBeenCalled();
  });
});
