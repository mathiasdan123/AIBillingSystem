/**
 * The operation key of a SOAP note save, and where it lives between requests.
 *
 * Each Save click on the SOAP notes page is one operation. Its key is minted
 * once, written to sessionStorage BEFORE the first request leaves, and sent
 * with every repeat of that request -- automatic retries, pressing Save again,
 * and a save after reloading the tab -- so the server can answer a repeat
 * from what the first request stored instead of storing it twice.
 *
 * There is ONE ENTRY PER USER AND PATIENT. Saving for another patient (or as
 * another user) adds an entry of its own and never touches the others, so an
 * operation whose outcome is still open is never replaced by a later save.
 *
 * What is stored is deliberately small: the key, who and which patient it was
 * minted for (ids only), the saved note's id, and the two statuses. No note
 * text and no goal text is ever written by this module.
 *
 * Lifecycle of an entry:
 *  - minted by beginSoapSaveOperation at the first Save click for that user
 *    and patient;
 *  - reused by every later Save for the same user and patient, whatever its
 *    status -- pending, unconfirmed or saved. Nothing here replaces it;
 *  - read back by the page on load, so a reload shows what is known about the
 *    save instead of starting over;
 *  - removed only by discardSoapSaveOperation, which the page calls for three
 *    explicit user actions (start new note, save as a separate note after a
 *    definite answer, discard a save request the server refused), and -- for
 *    RESOLVED entries only -- by the sign-out clearing of sensitive browser
 *    storage. An entry whose outcome is still unknown survives sign-out, so
 *    the same user can sign in again and repeat that save safely. Another
 *    user never uses it: entries are looked up by user and patient.
 */
import type { GoalLinkStatus } from './soapSaveOutcome';

export const SOAP_SAVE_OPERATION_STORAGE_KEY = 'soap-save-operation';

/** pending: sent, no answer yet. unconfirmed: no usable answer came back. saved: the server confirmed the note. */
export type SoapSaveNoteStatus = 'pending' | 'unconfirmed' | 'saved';
export type SoapSaveLinkStatus = GoalLinkStatus | 'pending';

export interface SoapSaveOperationState {
  operationKey: string;
  userId: string;
  patientId: number;
  soapNoteId: number | null;
  noteStatus: SoapSaveNoteStatus;
  goalLinkStatus: SoapSaveLinkStatus;
}

export interface SoapSaveContext {
  userId: string;
  patientId: number;
}

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTE_STATUSES: SoapSaveNoteStatus[] = ['pending', 'unconfirmed', 'saved'];
const LINK_STATUSES: SoapSaveLinkStatus[] = ['none', 'pending', 'saved', 'unconfirmed', 'rejected', 'changed'];

// Used when sessionStorage cannot be reached (private mode, storage disabled):
// the keys then still survive retries for as long as the page stays open.
let memoryState: string | null = null;
const memoryStore: KeyValueStore = {
  getItem: () => memoryState,
  setItem: (_key, value) => { memoryState = value; },
  removeItem: () => { memoryState = null; },
};

function defaultStore(): KeyValueStore {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
  } catch {
    // fall through to the in-memory store
  }
  return memoryStore;
}

/** A new operation key (a version-4 UUID). */
export function newOperationKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // randomUUID is only defined in secure contexts; getRandomValues is not.
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The entry as stored: the six known fields and nothing else, or null when it is not in the expected shape. */
function sanitize(v: any): SoapSaveOperationState | null {
  if (
    v && typeof v === 'object'
    && typeof v.operationKey === 'string' && UUID_RE.test(v.operationKey)
    && typeof v.userId === 'string' && v.userId !== ''
    && Number.isInteger(v.patientId) && v.patientId > 0
    && (v.soapNoteId === null || (Number.isInteger(v.soapNoteId) && v.soapNoteId > 0))
    && NOTE_STATUSES.includes(v.noteStatus)
    && LINK_STATUSES.includes(v.goalLinkStatus)
  ) {
    return {
      operationKey: v.operationKey,
      userId: v.userId,
      patientId: v.patientId,
      soapNoteId: v.soapNoteId,
      noteStatus: v.noteStatus,
      goalLinkStatus: v.goalLinkStatus,
    };
  }
  return null;
}

/** Every stored entry. Anything that is not a well-formed entry is ignored. */
export function listSoapSaveOperations(store: KeyValueStore = defaultStore()): SoapSaveOperationState[] {
  let raw: string | null = null;
  try {
    raw = store.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY);
  } catch {
    raw = null;
  }
  if (raw === null && store !== memoryStore) raw = memoryStore.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const list = parsed && typeof parsed === 'object' && Array.isArray(parsed.entries) ? parsed.entries : [];
    const entries: SoapSaveOperationState[] = [];
    for (const item of list) {
      const entry = sanitize(item);
      // One entry per user and patient: a later duplicate is ignored.
      if (entry && !entries.some((e) => e.userId === entry.userId && e.patientId === entry.patientId)) {
        entries.push(entry);
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function writeAll(store: KeyValueStore, entries: SoapSaveOperationState[]): void {
  // Only the known fields are ever written, whatever the caller passed.
  const value = JSON.stringify({ entries: entries.map((e) => sanitize(e)).filter(Boolean) });
  try {
    store.setItem(SOAP_SAVE_OPERATION_STORAGE_KEY, value);
  } catch {
    memoryStore.setItem(SOAP_SAVE_OPERATION_STORAGE_KEY, value);
  }
}

/** The entry for this user and patient, if there is one. */
export function findSoapSaveOperation(
  context: SoapSaveContext,
  store: KeyValueStore = defaultStore(),
): SoapSaveOperationState | null {
  return listSoapSaveOperations(store).find((e) => e.userId === context.userId && e.patientId === context.patientId) ?? null;
}

/** The entry holding this operation key, if there is one. */
export function findSoapSaveOperationByKey(
  operationKey: string,
  store: KeyValueStore = defaultStore(),
): SoapSaveOperationState | null {
  return listSoapSaveOperations(store).find((e) => e.operationKey === operationKey) ?? null;
}

/**
 * The operation for a Save click, stored before it is returned.
 *
 * If this user already has an entry for this patient it is returned as it is,
 * whatever its status: the next Save repeats that operation, and the server
 * then answers from the note it already stored (or says the content differs).
 * Otherwise a new entry is added. No entry -- this patient's or anyone
 * else's -- is ever replaced or removed here.
 */
export function beginSoapSaveOperation(
  context: SoapSaveContext,
  store: KeyValueStore = defaultStore(),
): SoapSaveOperationState {
  const entries = listSoapSaveOperations(store);
  const current = entries.find((e) => e.userId === context.userId && e.patientId === context.patientId);
  if (current) return current;
  const created: SoapSaveOperationState = {
    operationKey: newOperationKey(),
    userId: context.userId,
    patientId: context.patientId,
    soapNoteId: null,
    noteStatus: 'pending',
    goalLinkStatus: 'none',
  };
  writeAll(store, [...entries, created]);
  return created;
}

function update(
  store: KeyValueStore,
  operationKey: string,
  change: (state: SoapSaveOperationState) => SoapSaveOperationState,
): SoapSaveOperationState | null {
  const entries = listSoapSaveOperations(store);
  const index = entries.findIndex((e) => e.operationKey === operationKey);
  if (index === -1) return null;
  const next = change(entries[index]);
  entries[index] = next;
  writeAll(store, entries);
  return next;
}

/** No usable answer came back for the note save. A confirmed save is never set back to unconfirmed. */
export function markSoapSaveUnconfirmed(operationKey: string, store: KeyValueStore = defaultStore()) {
  return update(store, operationKey, (s) => (s.noteStatus === 'saved' ? s : { ...s, noteStatus: 'unconfirmed' }));
}

/**
 * The server confirmed the note. On the first confirmation the link step is
 * marked as started; a repeat of an already confirmed save leaves what is
 * known about its links alone.
 */
export function markSoapNoteSaved(operationKey: string, soapNoteId: number, store: KeyValueStore = defaultStore()) {
  return update(store, operationKey, (s) => (
    s.noteStatus === 'saved'
      ? { ...s, soapNoteId }
      : { ...s, soapNoteId, noteStatus: 'saved', goalLinkStatus: 'pending' }
  ));
}

/** True when a link outcome leaves something that can still be retried with the same key. */
export function goalLinksStillOpen(status: SoapSaveLinkStatus): boolean {
  return status === 'pending' || status === 'unconfirmed' || status === 'rejected';
}

/**
 * Record the outcome of the goal-link step. The entry is kept either way, so
 * a reload still knows this note was saved. "No goals were sent" does not
 * overwrite an earlier link outcome that is still open: an attempt whose
 * result is unknown stays unknown until a link request settles it.
 */
export function settleSoapSaveGoalLinks(
  operationKey: string,
  status: GoalLinkStatus,
  store: KeyValueStore = defaultStore(),
): SoapSaveOperationState | null {
  return update(store, operationKey, (s) => {
    if (status === 'none' && (s.goalLinkStatus === 'unconfirmed' || s.goalLinkStatus === 'rejected')) return s;
    return { ...s, goalLinkStatus: status };
  });
}

/**
 * What a reloaded page should show for a saved entry's links. A link request
 * that was still in flight when the page went away has an unknown result.
 */
export function restoredGoalLinkStatus(status: SoapSaveLinkStatus): GoalLinkStatus {
  return status === 'pending' ? 'unconfirmed' : status;
}

/**
 * True when a stored entry was minted for a different user or patient than
 * the one now on screen. Used after the server has refused a key outright, to
 * decide whether the page may offer to discard that entry.
 */
export function soapSaveOperationMismatch(
  entry: SoapSaveOperationState | null,
  context: { userId: string | null; patientId: number | null },
): boolean {
  if (!entry) return false;
  return entry.userId !== context.userId || entry.patientId !== context.patientId;
}

/**
 * True while what happened to the save is still unknown: the note's own
 * outcome is open (pending or unconfirmed), or the note is saved and its
 * goal-link step has no known result (unconfirmed, or still in flight when
 * the page went away). A saved note whose links are settled -- none sent,
 * saved, refused for a goal, or already saved with another selection -- is
 * resolved.
 */
export function soapSaveOperationUnresolved(entry: Pick<SoapSaveOperationState, 'noteStatus' | 'goalLinkStatus'>): boolean {
  if (entry.noteStatus !== 'saved') return true;
  return entry.goalLinkStatus === 'unconfirmed' || entry.goalLinkStatus === 'pending';
}

/**
 * What sign-out (and the idle-timeout sign-out) does to the stored
 * operations: resolved entries are removed, unresolved ones are kept exactly
 * as they are. Anything stored that is not a well-formed entry goes too.
 */
export function pruneSoapSaveOperationsForSignOut(store: KeyValueStore = defaultStore()): void {
  const kept = listSoapSaveOperations(store).filter(soapSaveOperationUnresolved);
  if (kept.length === 0) {
    clearSoapSaveOperations(store);
    return;
  }
  writeAll(store, kept);
}

/**
 * Remove ONE entry, by its operation key. Called only for an explicit user
 * action; nothing calls this on a patient change, a reload or a new save.
 */
export function discardSoapSaveOperation(operationKey: string, store: KeyValueStore = defaultStore()): void {
  const entries = listSoapSaveOperations(store);
  const remaining = entries.filter((e) => e.operationKey !== operationKey);
  if (remaining.length === entries.length) return;
  if (remaining.length === 0) {
    try {
      store.removeItem(SOAP_SAVE_OPERATION_STORAGE_KEY);
    } catch {
      // storage unavailable: nothing stored there to remove
    }
    memoryStore.removeItem(SOAP_SAVE_OPERATION_STORAGE_KEY);
    return;
  }
  writeAll(store, remaining);
}

/** Remove every entry, resolved or not. Nothing in the app calls this; it resets storage between tests. */
export function clearSoapSaveOperations(store: KeyValueStore = defaultStore()): void {
  try {
    store.removeItem(SOAP_SAVE_OPERATION_STORAGE_KEY);
  } catch {
    // storage unavailable
  }
  memoryStore.removeItem(SOAP_SAVE_OPERATION_STORAGE_KEY);
}
