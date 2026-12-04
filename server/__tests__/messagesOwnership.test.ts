/**
 * Practice ownership on the staff messaging routes (routes/messages.ts):
 *
 *   GET   /api/messages/conversations/:id
 *   POST  /api/messages/conversations
 *   POST  /api/messages/conversations/:id/messages
 *   PATCH /api/messages/conversations/:id/archive
 *
 * A conversation is reached by id only when it belongs to the caller's
 * practice, and a conversation is created only for a patient of the practice
 * it is created in. A record of another practice is answered exactly like one
 * that does not exist, and nothing else about it is read or written.
 *
 * MOCKED here so this runs under plain `npm test`: storage, the logger and
 * isAuthenticated -- the stand-in sets the same request shape the real one
 * leaves behind (req.user.claims.sub plus userPracticeId / userRole /
 * isPlatformAdmin). Because storage is mocked, this file checks what the
 * ROUTE asks storage for and what it answers; what the database holds
 * afterwards is checked in messagesOwnership.integration.test.ts (real
 * PostgreSQL, real password login, real isAuthenticated).
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

const { mockStorage } = vi.hoisted(() => {
  const names = [
    'getConversation', 'getConversationWithMessages', 'markConversationReadByTherapist', 'getConversations',
    'createConversation', 'archiveConversation', 'getPatient', 'getUser', 'createMessage',
    'createMessageNotification', 'createAuditLog', 'getUnreadCount', 'getMessage', 'softDeleteMessage',
  ];
  const mockStorage: Record<string, any> = {};
  for (const n of names) mockStorage[n] = vi.fn();
  return { mockStorage };
});

vi.mock('../storage', () => ({ storage: mockStorage }));
vi.mock('../services/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let caller: { sub?: string; practiceId?: number; role: string; isPlatformAdmin: boolean };
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: caller.sub } };
    req.userPracticeId = caller.practiceId;
    req.userRole = caller.role;
    req.isPlatformAdmin = caller.isPlatformAdmin;
    next();
  },
}));

import messagesRouter from '../routes/messages';

const PRACTICE_A = 11;
const PRACTICE_B = 22;
const CONV_A = 101; // practice A
const CONV_B = 202; // practice B
const MISSING = 909;
const PATIENT_A = 1001;
const PATIENT_B = 2002;

const conversations: Record<number, any> = {
  [CONV_A]: { id: CONV_A, practiceId: PRACTICE_A, patientId: PATIENT_A, therapistId: 'therapist-a', status: 'active' },
  [CONV_B]: { id: CONV_B, practiceId: PRACTICE_B, patientId: PATIENT_B, therapistId: 'therapist-b', status: 'active' },
};
const patients: Record<number, any> = {
  [PATIENT_A]: { id: PATIENT_A, practiceId: PRACTICE_A, firstName: 'Syn', lastName: 'PatientA' },
  [PATIENT_B]: { id: PATIENT_B, practiceId: PRACTICE_B, firstName: 'Syn', lastName: 'PatientB' },
};

const asTherapistA = () => { caller = { sub: 'therapist-a', practiceId: PRACTICE_A, role: 'therapist', isPlatformAdmin: false }; };
const asColleagueA = () => { caller = { sub: 'colleague-a', practiceId: PRACTICE_A, role: 'billing', isPlatformAdmin: false }; };
const asAdminB = () => { caller = { sub: 'admin-b', practiceId: PRACTICE_B, role: 'admin', isPlatformAdmin: false }; };
const asNoPractice = () => { caller = { sub: 'no-practice', practiceId: undefined, role: 'therapist', isPlatformAdmin: false }; };
const asPlatformAdmin = () => { caller = { sub: 'platform', practiceId: PRACTICE_B, role: 'admin', isPlatformAdmin: true }; };

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api', messagesRouter);
  return app;
}

/** Storage calls that read beyond the ownership lookup, or write anything. */
const BEYOND_LOOKUP = [
  'getConversationWithMessages', 'markConversationReadByTherapist', 'createConversation', 'archiveConversation',
  'createMessage', 'createMessageNotification', 'createAuditLog',
];
function expectNothingBeyondLookup() {
  for (const name of BEYOND_LOOKUP) expect(mockStorage[name], name).not.toHaveBeenCalled();
}

const MALFORMED_IDS = ['abc', '0', '-1', '1.5', '1e3', '0x10', '99999999999', '101abc', ' '];

describe('staff messaging routes: practice ownership', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStorage.getConversation.mockImplementation(async (id: number) => conversations[id]);
    mockStorage.getConversationWithMessages.mockImplementation(async (id: number) =>
      conversations[id] ? { conversation: conversations[id], messages: [], patient: patients[conversations[id].patientId] } : null);
    mockStorage.getPatient.mockImplementation(async (id: number) => patients[id]);
    mockStorage.getConversations.mockResolvedValue([]);
    mockStorage.createConversation.mockImplementation(async (c: any) => ({ id: 303, ...c }));
    mockStorage.archiveConversation.mockImplementation(async (id: number) => ({ ...conversations[id], status: 'archived' }));
    mockStorage.createMessage.mockImplementation(async (m: any) => ({ id: 5001, ...m }));
    mockStorage.getUser.mockResolvedValue({ firstName: 'Syn', lastName: 'Staff' });
    mockStorage.createMessageNotification.mockResolvedValue(undefined);
    mockStorage.createAuditLog.mockResolvedValue(undefined);
    mockStorage.markConversationReadByTherapist.mockResolvedValue(undefined);
    app = buildApp();
  });

  describe('GET /api/messages/conversations/:id', () => {
    it("returns the caller's own practice's conversation and marks it read", async () => {
      asTherapistA();
      const res = await request(app).get(`/api/messages/conversations/${CONV_A}`).expect(200);
      expect(res.body.conversation.id).toBe(CONV_A);
      expect(mockStorage.getConversationWithMessages).toHaveBeenCalledWith(CONV_A);
      expect(mockStorage.markConversationReadByTherapist).toHaveBeenCalledWith(CONV_A);
    });

    it('is open to any signed-in member of the same practice, not only the assigned therapist', async () => {
      asColleagueA();
      await request(app).get(`/api/messages/conversations/${CONV_A}`).expect(200);
    });

    it("answers another practice's conversation exactly like a missing one and reads nothing more", async () => {
      asAdminB();
      const other = await request(app).get(`/api/messages/conversations/${CONV_A}`).expect(404);
      expectNothingBeyondLookup();
      const missing = await request(app).get(`/api/messages/conversations/${MISSING}`).expect(404);
      expect(other.body).toEqual(missing.body);
      expect(other.body).toEqual({ message: 'Conversation not found' });
      expectNothingBeyondLookup();
    });

    it('refuses a caller who belongs to no practice', async () => {
      asNoPractice();
      await request(app).get(`/api/messages/conversations/${CONV_A}`).expect(404);
      await request(app).get(`/api/messages/conversations/${CONV_B}`).expect(404);
      expectNothingBeyondLookup();
    });

    it('answers a malformed id as not found without asking storage', async () => {
      asTherapistA();
      for (const id of MALFORMED_IDS) {
        await request(app).get(`/api/messages/conversations/${encodeURIComponent(id)}`).expect(404);
      }
      expect(mockStorage.getConversation).not.toHaveBeenCalled();
      expectNothingBeyondLookup();
    });

    it('lets a platform admin through, as on the other record routes', async () => {
      asPlatformAdmin();
      const res = await request(app).get(`/api/messages/conversations/${CONV_A}`).expect(200);
      expect(res.body.conversation.id).toBe(CONV_A);
    });
  });

  describe('POST /api/messages/conversations/:id/messages', () => {
    it("adds a message to the caller's own practice's conversation", async () => {
      asTherapistA();
      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_A}/messages`)
        .send({ content: '  synthetic message  ' })
        .expect(201);
      expect(res.body.conversationId).toBe(CONV_A);
      expect(mockStorage.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: CONV_A, senderId: 'therapist-a', senderType: 'therapist', content: 'synthetic message' }),
      );
      expect(mockStorage.createMessageNotification).toHaveBeenCalledWith(
        expect.objectContaining({ recipientType: 'patient', recipientId: String(PATIENT_A) }),
      );
    });

    it("writes nothing to another practice's conversation and answers like a missing one", async () => {
      asAdminB();
      const other = await request(app)
        .post(`/api/messages/conversations/${CONV_A}/messages`).send({ content: 'synthetic' }).expect(404);
      const missing = await request(app)
        .post(`/api/messages/conversations/${MISSING}/messages`).send({ content: 'synthetic' }).expect(404);
      expect(other.body).toEqual(missing.body);
      expectNothingBeyondLookup();
      expect(mockStorage.getUser).not.toHaveBeenCalled();
    });

    it('refuses a caller with no practice and a malformed id', async () => {
      asNoPractice();
      await request(app).post(`/api/messages/conversations/${CONV_A}/messages`).send({ content: 'synthetic' }).expect(404);
      asTherapistA();
      await request(app).post('/api/messages/conversations/abc/messages').send({ content: 'synthetic' }).expect(404);
      expectNothingBeyondLookup();
    });

    it('still requires content before anything is looked up', async () => {
      asTherapistA();
      await request(app).post(`/api/messages/conversations/${CONV_A}/messages`).send({ content: '   ' }).expect(400);
      expect(mockStorage.getConversation).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /api/messages/conversations/:id/archive', () => {
    it("archives the caller's own practice's conversation", async () => {
      asTherapistA();
      const res = await request(app).patch(`/api/messages/conversations/${CONV_A}/archive`).expect(200);
      expect(res.body.status).toBe('archived');
      expect(mockStorage.archiveConversation).toHaveBeenCalledWith(CONV_A);
    });

    it("does not archive another practice's conversation, a missing one or a malformed id", async () => {
      asAdminB();
      const other = await request(app).patch(`/api/messages/conversations/${CONV_A}/archive`).expect(404);
      const missing = await request(app).patch(`/api/messages/conversations/${MISSING}/archive`).expect(404);
      expect(other.body).toEqual(missing.body);
      await request(app).patch('/api/messages/conversations/abc/archive').expect(404);
      asNoPractice();
      await request(app).patch(`/api/messages/conversations/${CONV_B}/archive`).expect(404);
      expectNothingBeyondLookup();
    });
  });

  describe('POST /api/messages/conversations', () => {
    it("creates a conversation for a patient of the caller's own practice, in that practice", async () => {
      asTherapistA();
      const res = await request(app)
        .post('/api/messages/conversations')
        .send({ patientId: PATIENT_A, initialMessage: 'synthetic first message' })
        .expect(201);
      expect(res.body.isExisting).toBe(false);
      expect(mockStorage.createConversation).toHaveBeenCalledWith(
        expect.objectContaining({ practiceId: PRACTICE_A, patientId: PATIENT_A, therapistId: 'therapist-a' }),
      );
      expect(mockStorage.createMessage).toHaveBeenCalledOnce();
    });

    it('accepts the patient id as a numeric string, as a form would send it', async () => {
      asTherapistA();
      await request(app).post('/api/messages/conversations').send({ patientId: String(PATIENT_A) }).expect(201);
      expect(mockStorage.getPatient).toHaveBeenCalledWith(PATIENT_A);
    });

    it("creates nothing for another practice's patient and answers like a missing patient", async () => {
      asTherapistA();
      const other = await request(app).post('/api/messages/conversations').send({ patientId: PATIENT_B }).expect(404);
      const missing = await request(app).post('/api/messages/conversations').send({ patientId: 4040 }).expect(404);
      expect(other.body).toEqual(missing.body);
      expect(other.body).toEqual({ message: 'Patient not found' });
      expect(mockStorage.getConversations).not.toHaveBeenCalled();
      expectNothingBeyondLookup();
    });

    it('ignores a practice id sent by an ordinary caller', async () => {
      asTherapistA();
      await request(app)
        .post(`/api/messages/conversations?practiceId=${PRACTICE_B}`)
        .send({ patientId: PATIENT_B, practiceId: PRACTICE_B })
        .expect(404);
      expectNothingBeyondLookup();
    });

    it('answers a malformed patient id as not found without asking storage', async () => {
      asTherapistA();
      for (const patientId of ['abc', '1.5', '-3', { id: PATIENT_A }, [PATIENT_A]]) {
        await request(app).post('/api/messages/conversations').send({ patientId }).expect(404);
      }
      expect(mockStorage.getPatient).not.toHaveBeenCalled();
      expectNothingBeyondLookup();
    });

    it('still requires a patient id', async () => {
      asTherapistA();
      await request(app).post('/api/messages/conversations').send({}).expect(400);
      expectNothingBeyondLookup();
    });

    it('keeps a platform admin to patients of their own practice, whatever practice the request names', async () => {
      asPlatformAdmin();
      await request(app).post(`/api/messages/conversations?practiceId=${PRACTICE_A}`).send({ patientId: PATIENT_A }).expect(404);
      expectNothingBeyondLookup();
      await request(app).post(`/api/messages/conversations?practiceId=${PRACTICE_A}`).send({ patientId: PATIENT_B }).expect(201);
      expect(mockStorage.createConversation).toHaveBeenCalledWith(
        expect.objectContaining({ practiceId: PRACTICE_B, patientId: PATIENT_B }),
      );
    });
  });
});
