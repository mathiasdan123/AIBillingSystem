/**
 * A user or patient id named in a request must belong to the caller's own
 * practice. Another practice's id answers exactly like a missing one (404, same
 * body), and nothing is read, drafted, stored or changed:
 *
 *   credentialing  providerId on draft-packet, draft-application, bulk-draft-packet, POST /, PATCH /:id
 *   documents      POST /api/documents/patient/:patientId
 *   intake forms   POST /api/intake-forms/submissions
 *   booking        therapistId on availability and time-off (GET and POST)
 *
 * Storage, the database, the AI draft service and the document and intake
 * services are mocked; the stand-in for isAuthenticated leaves the same request
 * shape the real one does. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const OWN = 22;
const OTHER = 11;

const { mockStorage, mockDb, mockAi, mockDocs, mockIntake } = vi.hoisted(() => {
  const mockStorage: Record<string, any> = new Proxy({}, { get(t: any, p: string) { return (t[p] ??= vi.fn()); } });
  const chain = (result: () => any) => {
    const c: any = {};
    for (const m of ['values', 'set', 'where', 'from', 'orderBy']) c[m] = vi.fn(() => c);
    c.returning = vi.fn(async () => result());
    return c;
  };
  const mockDb = {
    insert: vi.fn(), update: vi.fn(), delete: vi.fn(), select: vi.fn(),
    _row: { id: 1 } as any,
    chain,
  };
  return {
    mockStorage, mockDb,
    mockAi: { draftCredentialingPacketLetter: vi.fn(), draftCredentialingApplication: vi.fn() },
    mockDocs: { uploadDocument: vi.fn(), getDocuments: vi.fn(), getDocument: vi.fn(), getDocumentStats: vi.fn(), deleteDocument: vi.fn() },
    mockIntake: {
      createTemplate: vi.fn(), getTemplates: vi.fn(), getTemplate: vi.fn(), updateTemplate: vi.fn(), submitForm: vi.fn(),
      getSubmissions: vi.fn(), getSubmission: vi.fn(), markReviewed: vi.fn(), getPendingSubmissions: vi.fn(),
    },
  };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../db', () => ({ db: mockDb, dbReady: Promise.resolve(), getDb: async () => mockDb }));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/credentialingAiService', () => mockAi);
vi.mock('../services/documentService', () => mockDocs);
vi.mock('../services/intakeFormService', () => mockIntake);
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-77' } };
    req.userPracticeId = OWN;
    req.userRole = 'admin';
    next();
  },
}));

import credentialingRouter from '../routes/credentialing';
import documentsRouter from '../routes/documents';
import intakeFormsRouter from '../routes/intake-forms';
import bookingRouter from '../routes/booking';

let app: Express;
beforeEach(() => {
  for (const k of Object.keys(mockStorage)) delete (mockStorage as any)[k];
  for (const group of [mockAi, mockDocs, mockIntake]) for (const fn of Object.values(group)) (fn as any).mockReset();
  mockDb.insert.mockReset(); mockDb.update.mockReset();
  mockDb.insert.mockImplementation(() => mockDb.chain(() => [mockDb._row]));
  mockDb.update.mockImplementation(() => mockDb.chain(() => [mockDb._row]));
  mockStorage.getUser.mockImplementation(async (id: string) => ({
    'ther-own': { id: 'ther-own', practiceId: OWN, firstName: 'Sam', lastName: 'Own', credentials: 'OTR/L', npiNumber: '1234567893' },
    'ther-other': { id: 'ther-other', practiceId: OTHER, firstName: 'Pat', lastName: 'Other', credentials: 'OTR/L', npiNumber: '1000000009' },
  } as any)[id]);
  mockStorage.getPatient.mockImplementation(async (id: number) => (id === 5 ? { id: 5, practiceId: OWN } : id === 80 ? { id: 80, practiceId: OTHER } : undefined));
  mockStorage.getPractice.mockResolvedValue({ id: OWN, name: 'Synthetic Practice' });
  mockStorage.getTherapistAvailability.mockResolvedValue([]);
  mockStorage.getPracticeAvailability.mockResolvedValue([]);
  mockStorage.setTherapistAvailability.mockImplementation(async (d: any) => ({ id: 1, ...d }));
  mockStorage.getTherapistTimeOff.mockResolvedValue([]);
  mockStorage.addTherapistTimeOff.mockImplementation(async (d: any) => ({ id: 1, ...d }));
  mockAi.draftCredentialingPacketLetter.mockResolvedValue({ letter: 'synthetic' });
  mockAi.draftCredentialingApplication.mockResolvedValue({ letter: 'synthetic' });
  mockDocs.uploadDocument.mockImplementation(async (_p: number, _pt: number, _u: string, d: any) => ({ id: 1, ...d }));
  mockIntake.submitForm.mockImplementation(async (_t: number, _p: number, patientId: number) => ({ id: 1, patientId }));
  app = express();
  app.use(express.json());
  app.use('/api/credentialing', credentialingRouter);
  app.use('/api/documents', documentsRouter);
  app.use('/api/intake-forms', intakeFormsRouter);
  app.use('/api', bookingRouter);
});

// ------------------------------------------------------------------ F7
describe('credentialing: providerId', () => {
  const DRAFT = { payerName: 'Synthetic Payer' };

  it.each(['draft-packet', 'draft-application'])('%s drafts for a provider of the caller\'s practice', async (route) => {
    const res = await request(app).post(`/api/credentialing/${route}`).send({ ...DRAFT, providerId: 'ther-own' });
    expect(res.status).toBe(200);
    const used = [...mockAi.draftCredentialingPacketLetter.mock.calls, ...mockAi.draftCredentialingApplication.mock.calls];
    expect(used).toHaveLength(1);
    expect(JSON.stringify(used[0])).toContain('1234567893');
  });

  it.each(['draft-packet', 'draft-application'])("%s: another practice's provider reads exactly like a missing one, and nothing is drafted or sent to the AI", async (route) => {
    const missing = await request(app).post(`/api/credentialing/${route}`).send({ ...DRAFT, providerId: 'no-such-user' });
    const theirs = await request(app).post(`/api/credentialing/${route}`).send({ ...DRAFT, providerId: 'ther-other' });
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Provider not found' });
    expect(theirs.status).toBe(missing.status);
    expect(theirs.body).toEqual(missing.body);
    expect(mockAi.draftCredentialingPacketLetter).not.toHaveBeenCalled();
    expect(mockAi.draftCredentialingApplication).not.toHaveBeenCalled();
    expect(JSON.stringify(theirs.body)).not.toContain('1000000009');
  });

  it('a freehand provider name still works with no providerId', async () => {
    const res = await request(app).post('/api/credentialing/draft-packet').send({ ...DRAFT, providerName: 'Alex Newhire' });
    expect(res.status).toBe(200);
  });

  it("bulk-draft-packet: another practice's provider is reported like a missing one and is not drafted", async () => {
    const res = await request(app).post('/api/credentialing/bulk-draft-packet').send({
      ...DRAFT, providers: [{ providerId: 'ther-own' }, { providerId: 'ther-other' }, { providerId: 'no-such-user' }],
    });
    expect(res.status).toBe(200);
    const [own, theirs, missing] = res.body.results;
    expect(own.success).toBe(true);
    expect(theirs.success).toBe(false);
    expect(theirs.error).toBe(missing.error);
    expect(mockAi.draftCredentialingPacketLetter).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(res.body)).not.toContain('1000000009');
  });

  it("POST /: another practice's provider answers 404 and nothing is stored", async () => {
    const body = { providerName: 'Sam Own', payerName: 'Synthetic Payer' };
    expect((await request(app).post('/api/credentialing').send({ ...body, providerId: 'ther-own' })).status).toBe(201);
    expect(mockDb.insert).toHaveBeenCalledTimes(1);
    mockDb.insert.mockClear();
    for (const providerId of ['ther-other', 'no-such-user']) {
      const res = await request(app).post('/api/credentialing').send({ ...body, providerId });
      expect(res.status, providerId).toBe(404);
      expect(res.body).toEqual({ message: 'Provider not found' });
    }
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("PATCH /:id: moving a record to another practice's provider answers 404 and nothing is changed; other edits do not look anyone up", async () => {
    expect((await request(app).patch('/api/credentialing/3').send({ providerId: 'ther-own' })).status).toBe(200);
    mockDb.update.mockClear();
    const res = await request(app).patch('/api/credentialing/3').send({ providerId: 'ther-other' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Provider not found' });
    expect(mockDb.update).not.toHaveBeenCalled();
    mockStorage.getUser.mockClear();
    expect((await request(app).patch('/api/credentialing/3').send({ notes: 'synthetic' })).status).toBe(200);
    expect(mockStorage.getUser).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ G7
describe('documents: POST /api/documents/patient/:patientId', () => {
  const FILE = { fileName: 'a.pdf', fileType: 'insurance_card', fileSize: 10, mimeType: 'application/pdf', storagePath: 'x/a.pdf' };

  it('files metadata for a patient of the caller\'s practice', async () => {
    const res = await request(app).post('/api/documents/patient/5').send(FILE);
    expect(res.status).toBe(201);
    expect(mockDocs.uploadDocument.mock.calls[0].slice(0, 3)).toEqual([OWN, 5, 'user-77']);
  });

  it("another practice's patient reads exactly like a missing one, and nothing is filed", async () => {
    const missing = await request(app).post('/api/documents/patient/999').send(FILE);
    const theirs = await request(app).post('/api/documents/patient/80').send(FILE);
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Patient not found' });
    expect(theirs.body).toEqual(missing.body);
    expect(mockDocs.uploadDocument).not.toHaveBeenCalled();
  });
});

describe('intake forms: POST /api/intake-forms/submissions', () => {
  const BODY = { templateId: 3, responses: { a: 'b' } };

  it("files a submission for a patient of the caller's practice, with the id as a number", async () => {
    for (const patientId of [5, '5']) {
      mockIntake.submitForm.mockClear();
      const res = await request(app).post('/api/intake-forms/submissions').send({ ...BODY, patientId });
      expect(res.status, String(patientId)).toBe(201);
      expect(mockIntake.submitForm.mock.calls).toEqual([[3, OWN, 5, { a: 'b' }]]);
    }
  });

  it("another practice's patient reads exactly like a missing one, and nothing is filed", async () => {
    const missing = await request(app).post('/api/intake-forms/submissions').send({ ...BODY, patientId: 999 });
    const theirs = await request(app).post('/api/intake-forms/submissions').send({ ...BODY, patientId: 80 });
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Patient not found' });
    expect(theirs.body).toEqual(missing.body);
    for (const patientId of ['5 OR 1=1', '5.5', { id: 5 }, [5]]) {
      expect((await request(app).post('/api/intake-forms/submissions').send({ ...BODY, patientId })).status, JSON.stringify(patientId)).toBe(404);
    }
    expect(mockIntake.submitForm).not.toHaveBeenCalled();
  });

  it('a body with a required field missing is still a 400 before the patient is looked up', async () => {
    expect((await request(app).post('/api/intake-forms/submissions').send({ templateId: 3, patientId: 5 })).status).toBe(400);
    expect(mockStorage.getPatient).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ G8
describe('booking: therapistId', () => {
  it("GET availability: a therapist of the caller's practice reads; another practice's reads like a missing one; none gives the practice's list", async () => {
    expect((await request(app).get('/api/booking/availability?therapistId=ther-own')).status).toBe(200);
    expect(mockStorage.getTherapistAvailability.mock.calls).toEqual([['ther-own']]);
    mockStorage.getTherapistAvailability.mockClear();
    const missing = await request(app).get('/api/booking/availability?therapistId=no-such-user');
    const theirs = await request(app).get('/api/booking/availability?therapistId=ther-other');
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ message: 'Therapist not found' });
    expect(theirs.body).toEqual(missing.body);
    expect(mockStorage.getTherapistAvailability).not.toHaveBeenCalled();
    expect((await request(app).get('/api/booking/availability')).status).toBe(200);
    expect(mockStorage.getPracticeAvailability.mock.calls).toEqual([[OWN]]);
  });

  it("POST availability: another practice's therapist answers 404 and no row is written or overwritten", async () => {
    const row = { dayOfWeek: 2, startTime: '09:00', endTime: '12:00' };
    const ok = await request(app).post('/api/booking/availability').send({ ...row, therapistId: 'ther-own', practiceId: OTHER });
    expect(ok.status).toBe(200);
    expect(mockStorage.setTherapistAvailability.mock.calls[0][0]).toMatchObject({ therapistId: 'ther-own', practiceId: OWN });
    mockStorage.setTherapistAvailability.mockClear();
    for (const therapistId of ['ther-other', 'no-such-user', undefined, 12]) {
      const res = await request(app).post('/api/booking/availability').send({ ...row, therapistId });
      expect(res.status, String(therapistId)).toBe(404);
      expect(res.body).toEqual({ message: 'Therapist not found' });
    }
    expect(mockStorage.setTherapistAvailability).not.toHaveBeenCalled();
  });

  it("GET time-off: a therapist of the caller's practice reads; another practice's, or none, reads like a missing one", async () => {
    expect((await request(app).get('/api/booking/time-off?therapistId=ther-own')).status).toBe(200);
    expect(mockStorage.getTherapistTimeOff).toHaveBeenCalledTimes(1);
    mockStorage.getTherapistTimeOff.mockClear();
    for (const url of ['/api/booking/time-off?therapistId=ther-other', '/api/booking/time-off?therapistId=no-such-user', '/api/booking/time-off']) {
      const res = await request(app).get(url);
      expect(res.status, url).toBe(404);
      expect(res.body).toEqual({ message: 'Therapist not found' });
    }
    expect(mockStorage.getTherapistTimeOff).not.toHaveBeenCalled();
  });

  it("POST time-off: another practice's therapist answers 404 and nothing is stored", async () => {
    const dates = { startDate: '2027-01-11', endDate: '2027-01-12' };
    expect((await request(app).post('/api/booking/time-off').send({ ...dates, therapistId: 'ther-own' })).status).toBe(200);
    mockStorage.addTherapistTimeOff.mockClear();
    for (const therapistId of ['ther-other', 'no-such-user', undefined]) {
      const res = await request(app).post('/api/booking/time-off').send({ ...dates, therapistId });
      expect(res.status, String(therapistId)).toBe(404);
      expect(res.body).toEqual({ message: 'Therapist not found' });
    }
    expect(mockStorage.addTherapistTimeOff).not.toHaveBeenCalled();
  });
});
