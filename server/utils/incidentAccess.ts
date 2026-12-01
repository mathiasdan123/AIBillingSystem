/**
 * Practice scope for the incident record routes (routes/breach-management.ts,
 * routes/breachNotificationRoutes.ts and the incident routes in
 * routes/compliance.ts).
 *
 * One rule, applied the same way in all three files: an incident reached by
 * id is acted on only when it belongs to the caller's practice, with the
 * platform admin exempt (isOwnedByCaller). A record of another practice is
 * answered exactly like one that does not exist, and nothing else about it
 * is loaded, changed or audited. The practice an ordinary user acts in never
 * comes from the request.
 */
import { storage } from '../storage';
import { isOwnedByCaller } from './clinicalOwnership';

/** A positive whole-number id from a route value; null for anything else. */
export function parseIncidentId(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^[1-9]\d{0,9}$/.test(text)) return null;
  const id = Number(text);
  return id <= 2147483647 ? id : null;
}

/**
 * The incident with this id when the caller may act on it, else undefined --
 * for a missing id and for another practice's incident alike.
 */
export async function loadOwnedIncident(req: any, id: number) {
  const incident = await storage.getBreachIncident(id);
  if (!incident || !isOwnedByCaller(req, incident.practiceId)) return undefined;
  return incident;
}

/**
 * The practice a create or list acts in. An ordinary user always acts in
 * their own practice, whatever the request names; a platform admin may name
 * another practice. Null when no practice can be established.
 */
export function resolveIncidentPractice(req: any, requested: unknown): number | null {
  const own: number | null = req.userPracticeId ?? null;
  if (!req.isPlatformAdmin) return own;
  const named = parseIncidentId(requested);
  return named ?? own;
}
