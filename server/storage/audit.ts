import {
  auditLog,
  authorizationAuditLog,
  baaRecords,
  breachIncidents,
  amendmentRequests,
  complianceChecks,
  conversations,
  messages,
  messageNotifications,
  patientPortalAccess,
  patientDocuments,
  patients,
  practices,
  type AuditLog,
  type InsertAuditLog,
  type BaaRecord,
  type InsertBaaRecord,
  type BreachIncident,
  type InsertBreachIncident,
  type AmendmentRequest,
  type InsertAmendmentRequest,
  type ComplianceCheck,
  type InsertComplianceCheck,
  type Conversation,
  type InsertConversation,
  type Message,
  type InsertMessage,
  type MessageNotification,
  type InsertMessageNotification,
  type PatientPortalAccess,
  type InsertPatientPortalAccess,
  type PatientDocument,
  type InsertPatientDocument,
  type Patient,
} from "@shared/schema";
import { db } from "../db";
import { eq, desc, and, or, gte, lte, lt, count, sum, sql, isNull, inArray, ne } from "drizzle-orm";
import { createHash, randomBytes } from "crypto";
import { getPatient, getPatientStatements } from "./patients";
import { auditEntryForEnvironment, authorizationAuditEntryForEnvironment } from "../services/demoAuditAllowlist";

// ==================== AUDIT LOG ====================

// Deterministic JSON with recursively sorted keys, so a jsonb round-trip that
// reorders `details` keys can't produce a false "tampered" verdict.
function stableStringify(value: any): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

// Canonical projection of the hashed columns, in a fixed order, computed
// identically at write and verify time. Defaults are applied here so the hashed
// value matches what is actually stored.
export function canonicalAuditPayload(e: Partial<InsertAuditLog>): string {
  return stableStringify({
    eventCategory: e.eventCategory ?? null,
    eventType: e.eventType ?? null,
    resourceType: e.resourceType ?? null,
    resourceId: e.resourceId ?? null,
    userId: e.userId ?? null,
    practiceId: e.practiceId ?? null,
    ipAddress: e.ipAddress ?? null,
    userAgent: e.userAgent ?? null,
    details: e.details ?? null,
    success: e.success ?? true,
  });
}

export async function createAuditLog(entry: InsertAuditLog): Promise<AuditLog> {
  // Normalize defaults once so the stored row and the hashed payload agree.
  // In the demo environment, anything a visitor supplied is dropped here, before
  // the hash is computed, so the hash covers exactly what is stored. Elsewhere
  // the entry is unchanged.
  const normalized: InsertAuditLog = auditEntryForEnvironment({ ...entry, success: entry.success ?? true });

  // Simple read-prev-then-insert (no transaction / advisory lock). This runs on
  // every PHI-access request via auditMiddleware, so it must NOT hold a pooled
  // connection on a global lock — doing so would serialize all audit writes and
  // can exhaust the connection pool under load. Two concurrent writers can in
  // theory read the same previousHash and fork the chain; verifyAuditLogIntegrity
  // tolerates that by scoping to the trailing contiguous hashed run and anchoring
  // on each row's real predecessor. DB-level immutability triggers
  // (add_audit_immutability.sql) remain the primary tamper defense.
  const [lastEntry] = await db
    .select({ integrityHash: auditLog.integrityHash })
    .from(auditLog)
    .orderBy(desc(auditLog.id))
    .limit(1);

  const previousHash = lastEntry?.integrityHash || "GENESIS";
  const hash = createHash("sha256")
    .update(previousHash + canonicalAuditPayload(normalized))
    .digest("hex");

  const [created] = await db
    .insert(auditLog)
    .values({ ...normalized, integrityHash: hash })
    .returning();
  return created;
}

/**
 * Writes a HIPAA-flavored row to `authorization_audit_log` — the dedicated
 * audit trail for the patient-insurance-authorization lifecycle (consent
 * given/revoked, link clicks, data accesses, etc.). Distinct from the
 * generic `audit_log` table, which uses a different schema (eventCategory,
 * resourceType, integrity-hash chain) for cross-cutting PHI access events.
 *
 * Was previously delegating to `createAuditLog`, which silently dropped
 * authorization-specific fields (authorizationId, actorEmail, dataScope) and
 * also tripped a NOT NULL violation on `eventCategory` — so the audit trail
 * was effectively not being recorded.
 */
export async function createAuditLogEntry(entry: any): Promise<any> {
  // Demo environment: only the practice (proven to be a demo practice), fixed
  // labels and the outcome are stored; otherwise the write is refused.
  const values = await authorizationAuditEntryForEnvironment(entry, async (practiceId) => {
    const [row] = await db.select({ isDemo: practices.isDemo }).from(practices).where(eq(practices.id, practiceId)).limit(1);
    return row?.isDemo === true;
  });
  const [created] = await db
    .insert(authorizationAuditLog)
    .values(values)
    .returning();
  return created;
}

export async function verifyAuditLogIntegrity(limit?: number): Promise<{ valid: boolean; checkedCount: number; brokenAtId?: number }> {
  // Verify the most recent `limit` rows.
  const window = await db
    .select()
    .from(auditLog)
    .orderBy(desc(auditLog.id))
    .limit(limit || 1000);
  const entries = window.reverse(); // back to ascending id

  if (entries.length === 0) return { valid: true, checkedCount: 0 };

  // We can only attest rows written under the current hashing scheme. Prod has a
  // legacy prefix of hash-less rows (pre-chain) and possibly older rows hashed
  // with a different format. So verify ONLY the trailing contiguous run of
  // hashed rows (everything since createAuditLog became the single write path),
  // and anchor previousHash on that run's immediate predecessor — exactly what
  // createAuditLog used at write time (its hash, or "GENESIS" if it was
  // hash-less / there was no predecessor). This makes legacy/interleaved rows a
  // non-event instead of a false "tampered" verdict, while still detecting any
  // mutation or deletion WITHIN the verified run.
  let runStart = entries.length;
  while (runStart > 0 && entries[runStart - 1].integrityHash) {
    runStart--;
  }
  if (runStart === entries.length) return { valid: true, checkedCount: 0 }; // no hashed rows yet

  // Anchor previousHash on the run's real predecessor BY ID. That predecessor may
  // be in-window or, if the hashed run is longer than `limit`, outside it — so we
  // query for it rather than relying on the window. createAuditLog used exactly
  // this row's hash (or "GENESIS" if it was hash-less / nonexistent).
  const firstRunRow = entries[runStart];
  const [pred] = await db
    .select({ integrityHash: auditLog.integrityHash })
    .from(auditLog)
    .where(lt(auditLog.id, firstRunRow.id))
    .orderBy(desc(auditLog.id))
    .limit(1);
  let previousHash = pred?.integrityHash || "GENESIS";
  let checked = 0;
  for (let i = runStart; i < entries.length; i++) {
    const entry = entries[i];
    checked++;
    const expectedHash = createHash("sha256")
      .update(previousHash + canonicalAuditPayload(entry as Partial<InsertAuditLog>))
      .digest("hex");
    if (entry.integrityHash !== expectedHash) {
      return { valid: false, checkedCount: checked, brokenAtId: entry.id };
    }
    previousHash = entry.integrityHash!;
  }
  return { valid: true, checkedCount: checked };
}

export async function getAuditLogsForResource(resourceType: string, resourceId: string): Promise<AuditLog[]> {
  return await db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.resourceType, resourceType), eq(auditLog.resourceId, resourceId)))
    .orderBy(desc(auditLog.createdAt));
}

export async function getAuditLogsPaginated(filters: {
  practiceId?: number;
  userId?: string;
  eventCategory?: string;
  startDate?: Date;
  endDate?: Date;
  page: number;
  limit: number;
}): Promise<{ logs: AuditLog[]; total: number }> {
  const conditions: any[] = [];
  if (filters.practiceId) conditions.push(eq(auditLog.practiceId, filters.practiceId));
  if (filters.userId) conditions.push(eq(auditLog.userId, filters.userId));
  if (filters.eventCategory) conditions.push(eq(auditLog.eventCategory, filters.eventCategory));
  if (filters.startDate) conditions.push(gte(auditLog.createdAt, filters.startDate));
  if (filters.endDate) conditions.push(lte(auditLog.createdAt, filters.endDate));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [totalResult] = await db
    .select({ count: count() })
    .from(auditLog)
    .where(whereClause);

  const logs = await db
    .select()
    .from(auditLog)
    .where(whereClause)
    .orderBy(desc(auditLog.createdAt))
    .limit(filters.limit)
    .offset((filters.page - 1) * filters.limit);

  return { logs, total: totalResult?.count || 0 };
}

// ==================== BAA RECORDS ====================

export async function createBaaRecord(record: InsertBaaRecord): Promise<BaaRecord> {
  const [created] = await db.insert(baaRecords).values(record).returning();
  return created;
}

// Includes this practice's own records plus any marked isPlatformWide -
// BAAs TherapyBill AI (the platform operator) holds with infrastructure
// vendors (AWS, Google Workspace) that cover every practice, not just the
// one whichever admin happened to enter the record under. The OR clause
// returns each row once even when both conditions match (e.g. a
// platform-wide record entered under this exact practiceId) - it's a
// single WHERE, not a union of separate queries.
export async function getBaaRecords(practiceId: number): Promise<BaaRecord[]> {
  return await db
    .select()
    .from(baaRecords)
    .where(or(eq(baaRecords.practiceId, practiceId), eq(baaRecords.isPlatformWide, true)))
    .orderBy(desc(baaRecords.createdAt));
}

export async function getBaaRecordById(id: number): Promise<BaaRecord | undefined> {
  const [record] = await db.select().from(baaRecords).where(eq(baaRecords.id, id));
  return record;
}

export async function updateBaaRecord(id: number, record: Partial<InsertBaaRecord>): Promise<BaaRecord> {
  const [updated] = await db
    .update(baaRecords)
    .set({ ...record, updatedAt: new Date() })
    .where(eq(baaRecords.id, id))
    .returning();
  return updated;
}

export async function deleteBaaRecord(id: number): Promise<void> {
  await db.delete(baaRecords).where(eq(baaRecords.id, id));
}

export async function getExpiringBaaRecords(daysAhead: number): Promise<BaaRecord[]> {
  const futureDate = new Date();
  futureDate.setDate(futureDate.getDate() + daysAhead);
  return await db
    .select()
    .from(baaRecords)
    .where(and(
      eq(baaRecords.status, 'active'),
      lte(baaRecords.expirationDate, futureDate.toISOString().split('T')[0]),
    ));
}

// ==================== BREACH INCIDENTS ====================

export async function createBreachIncident(data: InsertBreachIncident): Promise<BreachIncident> {
  const [created] = await db.insert(breachIncidents).values(data).returning();
  return created;
}

export async function getBreachIncident(id: number): Promise<BreachIncident | undefined> {
  const [incident] = await db.select().from(breachIncidents).where(eq(breachIncidents.id, id));
  return incident;
}

export async function updateBreachIncident(id: number, data: Partial<InsertBreachIncident>): Promise<BreachIncident> {
  const [updated] = await db
    .update(breachIncidents)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(breachIncidents.id, id))
    .returning();
  return updated;
}

export async function getBreachIncidentsByPractice(practiceId: number): Promise<BreachIncident[]> {
  return await db
    .select()
    .from(breachIncidents)
    .where(eq(breachIncidents.practiceId, practiceId))
    .orderBy(desc(breachIncidents.createdAt));
}

export async function getBreachesRequiringNotification(): Promise<BreachIncident[]> {
  const sixtyDaysAgo = new Date();
  sixtyDaysAgo.setDate(sixtyDaysAgo.getDate() - 60);
  return await db
    .select()
    .from(breachIncidents)
    .where(
      and(
        ne(breachIncidents.notificationStatus, "complete"),
        ne(breachIncidents.status, "closed"),
        gte(breachIncidents.discoveredAt, sixtyDaysAgo)
      )
    )
    .orderBy(breachIncidents.discoveredAt);
}

// ==================== AMENDMENT REQUESTS ====================

export async function createAmendmentRequest(data: InsertAmendmentRequest): Promise<AmendmentRequest> {
  const [created] = await db.insert(amendmentRequests).values(data).returning();
  return created;
}

export async function getAmendmentRequest(id: number): Promise<AmendmentRequest | undefined> {
  const [request] = await db.select().from(amendmentRequests).where(eq(amendmentRequests.id, id));
  return request;
}

export async function updateAmendmentRequest(id: number, data: Partial<InsertAmendmentRequest>): Promise<AmendmentRequest> {
  const [updated] = await db
    .update(amendmentRequests)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(amendmentRequests.id, id))
    .returning();
  return updated;
}

export async function getAmendmentRequestsByPatient(patientId: number): Promise<AmendmentRequest[]> {
  return await db
    .select()
    .from(amendmentRequests)
    .where(eq(amendmentRequests.patientId, patientId))
    .orderBy(desc(amendmentRequests.createdAt));
}

export async function getPendingAmendmentRequests(practiceId: number): Promise<AmendmentRequest[]> {
  return await db
    .select()
    .from(amendmentRequests)
    .where(
      and(
        eq(amendmentRequests.practiceId, practiceId),
        inArray(amendmentRequests.status, ["pending", "extended"])
      )
    )
    .orderBy(amendmentRequests.responseDeadline);
}

// ==================== COMPLIANCE CHECKS ====================

export async function getComplianceChecks(practiceId: number): Promise<ComplianceCheck[]> {
  return await db
    .select()
    .from(complianceChecks)
    .where(eq(complianceChecks.practiceId, practiceId))
    .orderBy(desc(complianceChecks.lastCheckedAt));
}

export async function upsertComplianceCheck(data: InsertComplianceCheck): Promise<ComplianceCheck> {
  const [existing] = await db
    .select()
    .from(complianceChecks)
    .where(and(
      eq(complianceChecks.practiceId, data.practiceId),
      eq(complianceChecks.checkType, data.checkType),
    ));

  if (existing) {
    const [updated] = await db
      .update(complianceChecks)
      .set({
        status: data.status,
        lastCheckedAt: new Date(),
        details: data.details,
        notes: data.notes,
      })
      .where(eq(complianceChecks.id, existing.id))
      .returning();
    return updated;
  }

  const [created] = await db.insert(complianceChecks).values(data).returning();
  return created;
}

// ==================== SECURE MESSAGING ====================

export function generatePatientAccessToken(): string {
  // CSPRNG: 32 random bytes -> 64 hex chars. Gates unauthenticated PHI access,
  // so must be unguessable (was Math.random()+Date.now(), predictable).
  return randomBytes(32).toString('hex');
}

export async function createConversation(conversation: InsertConversation): Promise<Conversation> {
  const patientAccessToken = generatePatientAccessToken();
  const tokenExpiry = new Date();
  tokenExpiry.setDate(tokenExpiry.getDate() + 30);

  const [result] = await db.insert(conversations).values({
    ...conversation,
    patientAccessToken,
    patientTokenExpiresAt: tokenExpiry,
  }).returning();
  return result;
}

export async function getConversation(id: number): Promise<Conversation | undefined> {
  const [result] = await db.select().from(conversations).where(eq(conversations.id, id));
  return result;
}

export async function getConversationByToken(token: string): Promise<Conversation | undefined> {
  const [result] = await db
    .select()
    .from(conversations)
    .where(and(
      eq(conversations.patientAccessToken, token),
      gte(conversations.patientTokenExpiresAt, new Date())
    ));
  return result;
}

export async function getConversations(practiceId: number, filters?: {
  therapistId?: string;
  patientId?: number;
  status?: string;
}): Promise<(Conversation & { patient: Patient | null })[]> {
  const conditions: any[] = [eq(conversations.practiceId, practiceId)];

  if (filters?.therapistId) conditions.push(eq(conversations.therapistId, filters.therapistId));
  if (filters?.patientId) conditions.push(eq(conversations.patientId, filters.patientId));
  if (filters?.status) conditions.push(eq(conversations.status, filters.status));

  const results = await db
    .select({
      conversation: conversations,
      patient: patients,
    })
    .from(conversations)
    .leftJoin(patients, eq(conversations.patientId, patients.id))
    .where(and(...conditions))
    .orderBy(desc(conversations.lastMessageAt));

  return results.map((r: { conversation: Conversation; patient: Patient | null }) => ({
    ...r.conversation,
    patient: r.patient,
  }));
}

export async function getPatientConversations(patientId: number): Promise<Conversation[]> {
  return await db
    .select()
    .from(conversations)
    .where(eq(conversations.patientId, patientId))
    .orderBy(desc(conversations.lastMessageAt));
}

export async function updateConversation(id: number, updates: Partial<InsertConversation>): Promise<Conversation> {
  const [result] = await db
    .update(conversations)
    .set({ ...updates, updatedAt: new Date() })
    .where(eq(conversations.id, id))
    .returning();
  return result;
}

export async function archiveConversation(id: number): Promise<Conversation> {
  return updateConversation(id, { status: 'archived' });
}

export async function createMessage(message: InsertMessage): Promise<Message> {
  const [result] = await db.insert(messages).values({
    ...message,
    deliveredAt: new Date(),
  }).returning();

  const conversation = await getConversation(message.conversationId);
  if (conversation) {
    const updates: Record<string, unknown> = {
      lastMessageAt: new Date(),
      updatedAt: new Date(),
    };

    if (message.senderType === 'therapist') {
      updates.unreadByPatient = (conversation.unreadByPatient || 0) + 1;
    } else {
      updates.unreadByTherapist = (conversation.unreadByTherapist || 0) + 1;
    }

    await db
      .update(conversations)
      .set(updates)
      .where(eq(conversations.id, message.conversationId));
  }

  return result;
}

export async function getMessage(id: number): Promise<Message | undefined> {
  const [result] = await db.select().from(messages).where(eq(messages.id, id));
  return result;
}

export async function getMessages(conversationId: number, limit: number = 50, offset: number = 0): Promise<Message[]> {
  return await db
    .select()
    .from(messages)
    .where(and(
      eq(messages.conversationId, conversationId),
      isNull(messages.deletedAt)
    ))
    .orderBy(desc(messages.createdAt))
    .limit(limit)
    .offset(offset);
}

export async function markMessageRead(id: number): Promise<Message> {
  const [result] = await db
    .update(messages)
    .set({
      readAt: new Date(),
      readByRecipient: true,
    })
    .where(eq(messages.id, id))
    .returning();
  return result;
}

export async function markConversationReadByTherapist(conversationId: number): Promise<void> {
  await db
    .update(messages)
    .set({
      readAt: new Date(),
      readByRecipient: true,
    })
    .where(and(
      eq(messages.conversationId, conversationId),
      eq(messages.senderType, 'patient'),
      isNull(messages.readAt)
    ));

  await db
    .update(conversations)
    .set({ unreadByTherapist: 0, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
}

export async function markConversationReadByPatient(conversationId: number): Promise<void> {
  await db
    .update(messages)
    .set({
      readAt: new Date(),
      readByRecipient: true,
    })
    .where(and(
      eq(messages.conversationId, conversationId),
      eq(messages.senderType, 'therapist'),
      isNull(messages.readAt)
    ));

  await db
    .update(conversations)
    .set({ unreadByPatient: 0, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
}

export async function softDeleteMessage(id: number, deletedBy: string): Promise<Message> {
  const [result] = await db
    .update(messages)
    .set({
      deletedAt: new Date(),
      deletedBy,
    })
    .where(eq(messages.id, id))
    .returning();
  return result;
}

export async function getUnreadCount(practiceId: number, therapistId?: string): Promise<number> {
  const conditions: any[] = [eq(conversations.practiceId, practiceId)];
  if (therapistId) conditions.push(eq(conversations.therapistId, therapistId));

  const [result] = await db
    .select({ total: sum(conversations.unreadByTherapist) })
    .from(conversations)
    .where(and(...conditions));

  return Number(result?.total || 0);
}

export async function getPatientUnreadCount(patientId: number): Promise<number> {
  const [result] = await db
    .select({ total: sum(conversations.unreadByPatient) })
    .from(conversations)
    .where(eq(conversations.patientId, patientId));

  return Number(result?.total || 0);
}

export async function createMessageNotification(notification: InsertMessageNotification): Promise<MessageNotification> {
  const [result] = await db.insert(messageNotifications).values(notification).returning();
  return result;
}

export async function updateMessageNotification(id: number, updates: Partial<InsertMessageNotification>): Promise<MessageNotification> {
  const [result] = await db
    .update(messageNotifications)
    .set(updates)
    .where(eq(messageNotifications.id, id))
    .returning();
  return result;
}

export async function getPendingNotifications(): Promise<MessageNotification[]> {
  return await db
    .select()
    .from(messageNotifications)
    .where(eq(messageNotifications.status, 'pending'))
    .orderBy(messageNotifications.createdAt);
}

export async function refreshPatientAccessToken(conversationId: number): Promise<Conversation> {
  const newToken = generatePatientAccessToken();
  const tokenExpiry = new Date();
  tokenExpiry.setDate(tokenExpiry.getDate() + 30);

  const [result] = await db
    .update(conversations)
    .set({
      patientAccessToken: newToken,
      patientTokenExpiresAt: tokenExpiry,
      updatedAt: new Date(),
    })
    .where(eq(conversations.id, conversationId))
    .returning();
  return result;
}

export async function getConversationWithMessages(id: number): Promise<{
  conversation: Conversation;
  messages: Message[];
  patient: Patient | null;
} | null> {
  const conversation = await getConversation(id);
  if (!conversation) return null;

  const msgs = await getMessages(id, 100);
  const patient = conversation.patientId
    ? await getPatient(conversation.patientId)
    : null;

  return {
    conversation,
    messages: msgs.reverse(),
    patient: patient || null,
  };
}

// ==================== PATIENT PORTAL ====================

export function generatePortalToken(): string {
  // CSPRNG: 32 random bytes -> 64 hex chars (was predictable Math.random()+Date.now()).
  return randomBytes(32).toString('hex');
}

export function generateMagicLinkToken(): string {
  // CSPRNG: 32 random bytes -> 64 hex chars (was predictable Math.random()+Date.now()).
  return randomBytes(32).toString('hex');
}

export async function createPatientPortalAccess(dataOrPatientId: InsertPatientPortalAccess | number, practiceId?: number): Promise<PatientPortalAccess> {
  if (typeof dataOrPatientId === 'object') {
    const [result] = await db.insert(patientPortalAccess).values(dataOrPatientId).returning();
    return result;
  }

  const portalToken = generatePortalToken();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 90);

  const [result] = await db.insert(patientPortalAccess).values({
    patientId: dataOrPatientId,
    practiceId: practiceId!,
    portalToken,
    portalTokenExpiresAt: expiresAt,
  }).returning();
  return result;
}

export async function updatePatientPortalMagicLink(id: number, magicLinkToken: string, magicLinkExpiresAt: Date): Promise<PatientPortalAccess> {
  const [result] = await db
    .update(patientPortalAccess)
    .set({
      magicLinkToken,
      magicLinkExpiresAt,
      magicLinkUsedAt: null,
      updatedAt: new Date(),
    })
    .where(eq(patientPortalAccess.id, id))
    .returning();
  return result;
}

export async function getPatientPortalAccess(patientId: number): Promise<PatientPortalAccess | undefined> {
  const [result] = await db
    .select()
    .from(patientPortalAccess)
    .where(and(
      eq(patientPortalAccess.patientId, patientId),
      eq(patientPortalAccess.isActive, true)
    ));
  return result;
}

export async function getPatientPortalByToken(token: string): Promise<PatientPortalAccess | undefined> {
  const [result] = await db
    .select()
    .from(patientPortalAccess)
    .where(and(
      eq(patientPortalAccess.portalToken, token),
      eq(patientPortalAccess.isActive, true),
      gte(patientPortalAccess.portalTokenExpiresAt, new Date())
    ));
  return result;
}

export async function getPatientPortalByMagicLink(token: string): Promise<PatientPortalAccess | undefined> {
  const [result] = await db
    .select()
    .from(patientPortalAccess)
    .where(and(
      eq(patientPortalAccess.magicLinkToken, token),
      eq(patientPortalAccess.isActive, true),
      gte(patientPortalAccess.magicLinkExpiresAt, new Date()),
      isNull(patientPortalAccess.magicLinkUsedAt)
    ));
  return result;
}

export async function createMagicLink(patientId: number): Promise<{ token: string; expiresAt: Date }> {
  const token = generateMagicLinkToken();
  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + 15);

  await db
    .update(patientPortalAccess)
    .set({
      magicLinkToken: token,
      magicLinkExpiresAt: expiresAt,
      magicLinkUsedAt: null,
      updatedAt: new Date(),
    })
    .where(eq(patientPortalAccess.patientId, patientId));

  return { token, expiresAt };
}

/** How long a portal session token stays valid, refreshed on each login. */
export const PORTAL_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function useMagicLink(token: string): Promise<PatientPortalAccess | null> {
  const access = await getPatientPortalByMagicLink(token);
  if (!access) return null;

  /**
   * Redeeming a magic link ROTATES the portal token.
   *
   * It previously returned the same long-lived token every time, so a token
   * that leaked once — a forwarded invite, a shared tablet, a link sitting in
   * an old email — stayed valid for its full life and re-inviting the patient
   * handed the leaker's copy right back. Rotation makes a new login
   * invalidate every older copy, which is what gives "just send them a fresh
   * link" any security value at all.
   *
   * The expiry is refreshed at the same time. It was set once at creation and
   * never extended, so an active patient was silently locked out on day 90
   * and re-inviting could not fix it (the invite reused the same expired
   * token). A sliding window keeps regular users logged in and still expires
   * an abandoned session.
   */
  const rotatedToken = randomBytes(32).toString('hex');

  const [result] = await db
    .update(patientPortalAccess)
    .set({
      portalToken: rotatedToken,
      portalTokenExpiresAt: new Date(Date.now() + PORTAL_TOKEN_TTL_MS),
      isActive: true,
      magicLinkUsedAt: new Date(),
      lastAccessedAt: new Date(),
      accessCount: (access.accessCount || 0) + 1,
      updatedAt: new Date(),
    })
    .where(eq(patientPortalAccess.id, access.id))
    .returning();

  return result;
}

/**
 * Revoke portal access — the missing half of the token lifecycle.
 *
 * getPatientPortalByToken already refuses a row with isActive=false, but
 * NOTHING in the codebase ever set it false, so a leaked link could not be
 * killed by anyone: not the patient, not the practice. Used by patient logout
 * and by staff when a link goes to the wrong person.
 */
export async function revokePortalAccess(patientId: number): Promise<boolean> {
  const result = await db
    .update(patientPortalAccess)
    .set({
      isActive: false,
      // Rotate on the way out so the old token is dead even if the row is
      // reactivated later.
      portalToken: randomBytes(32).toString('hex'),
      updatedAt: new Date(),
    })
    .where(eq(patientPortalAccess.patientId, patientId))
    .returning();

  return result.length > 0;
}

export async function updatePortalAccess(patientId: number): Promise<void> {
  await db
    .update(patientPortalAccess)
    .set({
      lastAccessedAt: new Date(),
      accessCount: sql`${patientPortalAccess.accessCount} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(patientPortalAccess.patientId, patientId));
}

export async function refreshPortalToken(patientId: number): Promise<PatientPortalAccess> {
  const newToken = generatePortalToken();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 90);

  const [result] = await db
    .update(patientPortalAccess)
    .set({
      portalToken: newToken,
      portalTokenExpiresAt: expiresAt,
      updatedAt: new Date(),
    })
    .where(eq(patientPortalAccess.patientId, patientId))
    .returning();

  return result;
}

export async function createPatientDocument(document: InsertPatientDocument): Promise<PatientDocument> {
  const [result] = await db.insert(patientDocuments).values(document).returning();
  return result;
}

export async function getPatientDocuments(patientId: number, visibleToPatient?: boolean): Promise<PatientDocument[]> {
  const conditions: any[] = [eq(patientDocuments.patientId, patientId)];
  if (visibleToPatient !== undefined) {
    conditions.push(eq(patientDocuments.visibleToPatient, visibleToPatient));
  }

  return await db
    .select()
    .from(patientDocuments)
    .where(and(...conditions))
    .orderBy(desc(patientDocuments.createdAt));
}

export async function getPatientDocument(id: number): Promise<PatientDocument | undefined> {
  const [result] = await db.select().from(patientDocuments).where(eq(patientDocuments.id, id));
  return result;
}

export async function updatePatientDocument(id: number, updates: Partial<InsertPatientDocument>): Promise<PatientDocument> {
  const [result] = await db
    .update(patientDocuments)
    .set({ ...updates, updatedAt: new Date() })
    .where(eq(patientDocuments.id, id))
    .returning();
  return result;
}

export async function markDocumentViewed(id: number): Promise<PatientDocument> {
  const [result] = await db
    .update(patientDocuments)
    .set({ viewedAt: new Date(), updatedAt: new Date() })
    .where(eq(patientDocuments.id, id))
    .returning();
  return result;
}

export async function markDocumentDownloaded(id: number): Promise<PatientDocument> {
  const [result] = await db
    .update(patientDocuments)
    .set({ downloadedAt: new Date(), updatedAt: new Date() })
    .where(eq(patientDocuments.id, id))
    .returning();
  return result;
}

export async function signDocument(id: number, signatureData: string): Promise<PatientDocument> {
  const [result] = await db
    .update(patientDocuments)
    .set({
      signedAt: new Date(),
      signatureData,
      updatedAt: new Date(),
    })
    .where(eq(patientDocuments.id, id))
    .returning();
  return result;
}

export async function getPatientPortalDashboard(patientId: number): Promise<{
  patient: Patient | null;
  upcomingAppointments: any[];
  recentStatements: any[];
  unreadMessages: number;
  documents: PatientDocument[];
}> {
  const patient = await getPatient(patientId);

  const now = new Date();
  // Import lazily to avoid circular
  const { getAppointments } = await import('./appointments');
  const allAppointments = patient?.practiceId
    ? await getAppointments(patient.practiceId)
    : [];
  const upcomingAppointments = allAppointments
    .filter((apt: any) => apt.patientId === patientId && new Date(apt.startTime) >= now && apt.status !== 'cancelled')
    .sort((a: any, b: any) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime())
    .slice(0, 5);

  const statements = await getPatientStatements(patientId);
  const recentStatements = statements.slice(0, 5);

  const unreadMessages = await getPatientUnreadCount(patientId);

  const documents = await getPatientDocuments(patientId, true);

  return {
    patient: patient || null,
    upcomingAppointments,
    recentStatements,
    unreadMessages,
    documents,
  };
}
