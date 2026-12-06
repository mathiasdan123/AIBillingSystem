/**
 * Mass-assignment guard for update paths.
 *
 * Many update handlers spread `req.body` straight into a Drizzle `.set({...})`.
 * Drizzle ignores unknown keys, but ownership/identity/audit columns ARE real
 * columns — so a caller could re-parent a record to another practice/patient or
 * forge audit fields by including them in the body. stripImmutable() removes
 * those columns before the write. Use it at any `.set({ ...userSuppliedUpdates })`
 * sink; pass `extra` to protect additional table-specific columns.
 */
const ALWAYS_IMMUTABLE = [
  'id',
  'practiceId',
  'practice_id',
  'patientId',
  'patient_id',
  'userId',
  'user_id',
  'createdAt',
  'created_at',
  'createdBy',
  'created_by',
  'updatedAt',
  'updated_at',
  'deletedAt',
  'deleted_at',
  'integrityHash',
  'integrity_hash',
] as const;

export function stripImmutable<T extends Record<string, any>>(
  updates: T,
  extra: string[] = [],
): Partial<T> {
  if (!updates || typeof updates !== 'object') return {} as Partial<T>;
  const blocked = new Set<string>([...ALWAYS_IMMUTABLE, ...extra]);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(updates)) {
    if (blocked.has(k)) continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

/**
 * Allow-list counterpart of stripImmutable, for routes that take an update
 * from a request body: only the named fields survive, whatever else the body
 * carries. Use it where the set of fields a caller may change is known, so a
 * column added to the table later is not writable until it is listed.
 */
export function pickAllowed(
  updates: unknown,
  allowed: readonly string[],
): Record<string, any> {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return {};
  const out: Record<string, any> = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(updates, key)) out[key] = (updates as Record<string, any>)[key];
  }
  return out;
}

/** Thrown by coerceTimestamps for a value that is not a date. */
export class InvalidFieldError extends Error {
  constructor(readonly field: string) {
    super(`${field} is not a valid date`);
    this.name = 'InvalidFieldError';
  }
}

/**
 * Timestamp columns need a Date, and a request body carries a string. Turns
 * each named field that is present into a Date in place (null and '' clear
 * it) and throws InvalidFieldError for one that is not a date.
 */
export function coerceTimestamps(updates: Record<string, any>, fields: readonly string[]): void {
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(updates, field)) continue;
    const value = updates[field];
    if (value === null || value === '') {
      updates[field] = null;
      continue;
    }
    const date = typeof value === 'string' || typeof value === 'number' || value instanceof Date ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) throw new InvalidFieldError(field);
    updates[field] = date;
  }
}
