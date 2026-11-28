/**
 * The client side of saving a SOAP note once:
 *
 *  - the operation key's lifecycle in sessionStorage (lib/soapSaveOperation):
 *    one entry per user and patient, minted and stored before the first
 *    request, reused for every later save by that user for that patient
 *    (unknown outcome or already confirmed), never replaced by a save for
 *    anyone else, removed only by an explicit discard or by sign-out -- and
 *    never stored with any note or goal text;
 *  - the typed outcome of a rejected save request (lib/soapSaveOutcome), and
 *    that saving a separate new note is offered only after the two definite
 *    answers (content changed, original removed), never while the outcome is
 *    unknown;
 *  - the typed outcome of a goal-link request that carried the operation key.
 *
 * Not covered here: the page itself and the browser's automatic retries (see
 * the browser checks), and anything the server does.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  SOAP_SAVE_OPERATION_STORAGE_KEY,
  beginSoapSaveOperation,
  clearSoapSaveOperations,
  discardSoapSaveOperation,
  findSoapSaveOperation,
  findSoapSaveOperationByKey,
  goalLinksStillOpen,
  listSoapSaveOperations,
  markSoapNoteSaved,
  markSoapSaveUnconfirmed,
  newOperationKey,
  pruneSoapSaveOperationsForSignOut,
  restoredGoalLinkStatus,
  settleSoapSaveGoalLinks,
  soapSaveOperationMismatch,
  soapSaveOperationUnresolved,
} from '@/lib/soapSaveOperation';
import { clearSensitiveStorage } from '@/lib/clearSensitiveStorage';
import {
  GOAL_LINKS_CHANGED_WARNING,
  GOAL_LINKS_REJECTED_WARNING,
  RESTORED_SAVED_NOTE_MESSAGE,
  SOAP_SAVE_DISCARD_ACTION,
  SOAP_SAVE_DISCARD_CONFIRM,
  SOAP_SAVE_REFUSED_IDS_DIFFER_NOTE,
  SOAP_SAVE_REFUSED_MESSAGE,
  START_NEW_NOTE_LINKS_UNCONFIRMED_CONFIRM,
  classifySoapSaveError,
  describeSoapSave,
  describeSoapSaveFailure,
  goalLinksCanRetry,
  linkGoalProgress,
  parseApiError,
  type SoapSaveFailureKind,
} from '@/lib/soapSaveOutcome';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ME = { userId: 'user-1', patientId: 7 };

/** A Storage stand-in that records every value ever written to it. */
function fakeStore() {
  const data = new Map<string, string>();
  const written: string[] = [];
  return {
    written,
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => { data.set(k, v); written.push(v); },
    removeItem: (k: string) => { data.delete(k); },
    raw: () => data.get(SOAP_SAVE_OPERATION_STORAGE_KEY) ?? null,
  };
}

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  clearSoapSaveOperations();
  window.sessionStorage.clear();
});
afterEach(() => {
  consoleError.mockRestore();
});

describe('operation key lifecycle', () => {
  const entriesIn = (store: ReturnType<typeof fakeStore>) => JSON.parse(store.raw()!).entries as any[];

  it('the first Save click mints a UUID and stores it before it is returned', () => {
    const store = fakeStore();
    const op = beginSoapSaveOperation(ME, store);
    expect(op.operationKey).toMatch(UUID_V4);
    expect(op).toEqual({ operationKey: op.operationKey, userId: 'user-1', patientId: 7, soapNoteId: null, noteStatus: 'pending', goalLinkStatus: 'none' });
    // Already in storage at the moment the caller gets the key.
    expect(entriesIn(store)).toEqual([op]);
  });

  it('uses sessionStorage by default (not localStorage)', () => {
    const op = beginSoapSaveOperation(ME);
    expect(JSON.parse(window.sessionStorage.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY)!).entries[0].operationKey).toBe(op.operationKey);
    expect(window.localStorage.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY)).toBeNull();
  });

  it('the same key is used for an automatic retry, after an unconfirmed outcome, and after a reload', () => {
    const store = fakeStore();
    const { operationKey } = beginSoapSaveOperation(ME, store);
    // automatic retry: the save function runs again
    expect(beginSoapSaveOperation(ME, store).operationKey).toBe(operationKey);
    // no usable answer came back
    expect(markSoapSaveUnconfirmed(operationKey, store)).toMatchObject({ operationKey, noteStatus: 'unconfirmed' });
    expect(beginSoapSaveOperation(ME, store).operationKey).toBe(operationKey);
    // reload: nothing in memory, only what storage holds
    expect(findSoapSaveOperation(ME, store)).toMatchObject({ operationKey, noteStatus: 'unconfirmed' });
    expect(beginSoapSaveOperation({ ...ME }, store).operationKey).toBe(operationKey);
    expect(entriesIn(store)).toHaveLength(1);
  });

  // G1: the page had the "saved" answer, then was reloaded before it finished.
  it('a confirmed save is reused too: the next Save for that user and patient sends the same key, never a new one', () => {
    const store = fakeStore();
    const { operationKey } = beginSoapSaveOperation(ME, store);
    markSoapNoteSaved(operationKey, 600, store);
    for (const linkStatus of ['pending', 'none', 'saved', 'changed', 'unconfirmed', 'rejected'] as const) {
      if (linkStatus !== 'pending') settleSoapSaveGoalLinks(operationKey, linkStatus, store);
      const again = beginSoapSaveOperation(ME, store);
      expect(again.operationKey).toBe(operationKey);
      expect(again).toMatchObject({ noteStatus: 'saved', soapNoteId: 600 });
    }
    expect(entriesIn(store)).toHaveLength(1);
  });

  // G2: an open operation for patient A must survive saves for anyone else.
  it.each(['pending', 'unconfirmed'] as const)(
    'a %s entry is never replaced: saving for another patient or as another user adds an entry and leaves it intact',
    (status) => {
      const store = fakeStore();
      const first = beginSoapSaveOperation(ME, store);
      if (status === 'unconfirmed') markSoapSaveUnconfirmed(first.operationKey, store);
      const before = findSoapSaveOperation(ME, store);

      const otherPatient = beginSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store);
      const otherUser = beginSoapSaveOperation({ userId: 'user-2', patientId: 7 }, store);
      expect(new Set([first.operationKey, otherPatient.operationKey, otherUser.operationKey]).size).toBe(3);
      // The other patient's save runs to completion and is discarded by "Start new note".
      markSoapNoteSaved(otherPatient.operationKey, 700, store);
      settleSoapSaveGoalLinks(otherPatient.operationKey, 'saved', store);
      discardSoapSaveOperation(otherPatient.operationKey, store);

      // Back on the first patient: the original entry and key, untouched.
      expect(findSoapSaveOperation(ME, store)).toEqual(before);
      expect(beginSoapSaveOperation(ME, store).operationKey).toBe(first.operationKey);
      expect(listSoapSaveOperations(store).map((e) => e.operationKey).sort())
        .toEqual([first.operationKey, otherUser.operationKey].sort());
    },
  );

  it('entries are found by user and patient, and by key', () => {
    const store = fakeStore();
    const a = beginSoapSaveOperation(ME, store);
    const b = beginSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store);
    expect(findSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store)).toEqual(b);
    expect(findSoapSaveOperation({ userId: 'user-2', patientId: 7 }, store)).toBeNull();
    expect(findSoapSaveOperationByKey(a.operationKey, store)).toEqual(a);
    expect(findSoapSaveOperationByKey('3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59', store)).toBeNull();
  });

  it('confirming the note keeps the entry; a repeat confirmation leaves what is known about its links alone', () => {
    const store = fakeStore();
    const { operationKey } = beginSoapSaveOperation(ME, store);
    expect(markSoapNoteSaved(operationKey, 600, store)).toEqual({
      operationKey, userId: 'user-1', patientId: 7, soapNoteId: 600, noteStatus: 'saved', goalLinkStatus: 'pending',
    });
    // An "unconfirmed" attempt reported late does not undo a confirmed save.
    expect(markSoapSaveUnconfirmed(operationKey, store)).toMatchObject({ noteStatus: 'saved' });
    settleSoapSaveGoalLinks(operationKey, 'unconfirmed', store);
    // The save is replayed (after a reload): still saved, links still unconfirmed.
    expect(markSoapNoteSaved(operationKey, 600, store)).toMatchObject({ noteStatus: 'saved', goalLinkStatus: 'unconfirmed' });
  });

  it.each(['none', 'saved', 'changed', 'unconfirmed', 'rejected'] as const)(
    'links settled as "%s": the outcome is recorded and the entry is kept, so a reload still knows the note was saved',
    (status) => {
      const store = fakeStore();
      const { operationKey } = beginSoapSaveOperation(ME, store);
      markSoapNoteSaved(operationKey, 600, store);
      expect(settleSoapSaveGoalLinks(operationKey, status, store)).toMatchObject({ operationKey, soapNoteId: 600, noteStatus: 'saved', goalLinkStatus: status });
      expect(findSoapSaveOperation(ME, store)).toMatchObject({ operationKey, goalLinkStatus: status });
    },
  );

  it('"no goals were sent" does not overwrite a link outcome that is still open', () => {
    const store = fakeStore();
    const { operationKey } = beginSoapSaveOperation(ME, store);
    markSoapNoteSaved(operationKey, 600, store);
    for (const open of ['unconfirmed', 'rejected'] as const) {
      settleSoapSaveGoalLinks(operationKey, open, store);
      expect(settleSoapSaveGoalLinks(operationKey, 'none', store)).toMatchObject({ goalLinkStatus: open });
    }
    // A link request that settles does replace it.
    expect(settleSoapSaveGoalLinks(operationKey, 'saved', store)).toMatchObject({ goalLinkStatus: 'saved' });
  });

  it('what a reloaded page shows for the links: an in-flight link request has an unknown result', () => {
    expect(restoredGoalLinkStatus('pending')).toBe('unconfirmed');
    for (const status of ['none', 'saved', 'changed', 'unconfirmed', 'rejected'] as const) {
      expect(restoredGoalLinkStatus(status)).toBe(status);
    }
    expect((['pending', 'unconfirmed', 'rejected'] as const).map(goalLinksStillOpen)).toEqual([true, true, true]);
    expect((['none', 'saved', 'changed'] as const).map(goalLinksStillOpen)).toEqual([false, false, false]);
  });

  it('discarding removes exactly one entry, by key; the next save for that user and patient mints a new key', () => {
    const store = fakeStore();
    const a = beginSoapSaveOperation(ME, store);
    const b = beginSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store);
    markSoapSaveUnconfirmed(b.operationKey, store);
    discardSoapSaveOperation(a.operationKey, store);
    expect(findSoapSaveOperation(ME, store)).toBeNull();
    expect(findSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store)).toMatchObject({ operationKey: b.operationKey, noteStatus: 'unconfirmed' });
    expect(beginSoapSaveOperation(ME, store).operationKey).not.toBe(a.operationKey);
    // A key that is not stored removes nothing.
    discardSoapSaveOperation('3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59', store);
    expect(listSoapSaveOperations(store)).toHaveLength(2);
    // Removing the last entry leaves no storage item at all.
    for (const e of listSoapSaveOperations(store)) discardSoapSaveOperation(e.operationKey, store);
    expect(store.raw()).toBeNull();
  });

  it('updates for a key that is not stored are ignored', () => {
    const store = fakeStore();
    const current = beginSoapSaveOperation(ME, store);
    const unknown = '3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59';
    expect(markSoapNoteSaved(unknown, 600, store)).toBeNull();
    expect(markSoapSaveUnconfirmed(unknown, store)).toBeNull();
    expect(settleSoapSaveGoalLinks(unknown, 'saved', store)).toBeNull();
    expect(listSoapSaveOperations(store)).toEqual([current]);
  });

  it('ids differ: true only when a stored entry belongs to a different user or patient than the one on screen', () => {
    const store = fakeStore();
    const entry = beginSoapSaveOperation(ME, store);
    expect(soapSaveOperationMismatch(entry, { userId: 'user-1', patientId: 7 })).toBe(false);
    expect(soapSaveOperationMismatch(entry, { userId: 'user-2', patientId: 7 })).toBe(true);
    expect(soapSaveOperationMismatch(entry, { userId: 'user-1', patientId: 8 })).toBe(true);
    expect(soapSaveOperationMismatch(entry, { userId: null, patientId: 7 })).toBe(true);
    // No stored entry: nothing to discard, so nothing is offered.
    expect(soapSaveOperationMismatch(null, { userId: 'user-1', patientId: 7 })).toBe(false);
  });

  it('key refusal, ids differ: the refused entry is removed, other entries stay, and the next save uses a new key', () => {
    const store = fakeStore();
    // An entry minted while user-1 was signed in; another patient's open save alongside it.
    const refused = beginSoapSaveOperation(ME, store);
    markSoapSaveUnconfirmed(refused.operationKey, store);
    const other = beginSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store);
    markSoapSaveUnconfirmed(other.operationKey, store);
    // The server refused the key and the page now knows user-2 is signed in.
    const onScreen = { userId: 'user-2', patientId: 7 };
    expect(soapSaveOperationMismatch(findSoapSaveOperationByKey(refused.operationKey, store), onScreen)).toBe(true);
    discardSoapSaveOperation(refused.operationKey, store);
    expect(findSoapSaveOperationByKey(refused.operationKey, store)).toBeNull();
    expect(findSoapSaveOperationByKey(other.operationKey, store)).toMatchObject({ noteStatus: 'unconfirmed' });
    const fresh = beginSoapSaveOperation(onScreen as { userId: string; patientId: number }, store);
    expect(fresh.operationKey).not.toBe(refused.operationKey);
    expect(fresh).toMatchObject({ userId: 'user-2', patientId: 7, noteStatus: 'pending' });
  });

  it('key refusal, ids match: the same discard removes only that entry, and the next Save for the same user and patient mints a new key', () => {
    const store = fakeStore();
    const refused = beginSoapSaveOperation(ME, store);
    markSoapSaveUnconfirmed(refused.operationKey, store);
    const other = beginSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store);
    // The entry was minted for exactly the user and patient on screen.
    expect(soapSaveOperationMismatch(findSoapSaveOperationByKey(refused.operationKey, store), ME)).toBe(false);
    // Until it is discarded, every Save for them keeps sending the refused key.
    expect(beginSoapSaveOperation(ME, store).operationKey).toBe(refused.operationKey);
    discardSoapSaveOperation(refused.operationKey, store);
    expect(findSoapSaveOperationByKey(refused.operationKey, store)).toBeNull();
    expect(findSoapSaveOperationByKey(other.operationKey, store)).toEqual(other);
    const fresh = beginSoapSaveOperation(ME, store);
    expect(fresh.operationKey).not.toBe(refused.operationKey);
    expect(fresh).toMatchObject({ userId: 'user-1', patientId: 7, noteStatus: 'pending', soapNoteId: null });
  });

  it('only the six known fields are ever written per entry -- no note text, no goal text', () => {
    const store = fakeStore();
    const { operationKey } = beginSoapSaveOperation(
      { ...ME, subjective: 'CLINICAL TEXT', note: { plan: 'CLINICAL PLAN' }, goalProgressEntries: [{ progressNote: 'GOAL TEXT' }] } as any,
      store,
    );
    markSoapSaveUnconfirmed(operationKey, store);
    markSoapNoteSaved(operationKey, 600, store);
    settleSoapSaveGoalLinks(operationKey, 'rejected', store);
    beginSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store);
    expect(store.written.length).toBeGreaterThanOrEqual(5);
    for (const value of store.written) {
      const parsed = JSON.parse(value);
      expect(Object.keys(parsed)).toEqual(['entries']);
      for (const entry of parsed.entries) {
        expect(Object.keys(entry).sort()).toEqual(['goalLinkStatus', 'noteStatus', 'operationKey', 'patientId', 'soapNoteId', 'userId']);
      }
      expect(value).not.toMatch(/CLINICAL|GOAL TEXT/);
    }
  });

  it.each([
    ['not JSON', 'not json'],
    ['an array', '[]'],
    ['the earlier single-entry shape', JSON.stringify({ operationKey: '3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59', userId: 'user-1', patientId: 7, soapNoteId: null, noteStatus: 'pending', goalLinkStatus: 'none' })],
    ['an entry whose key is not a UUID', JSON.stringify({ entries: [{ operationKey: 'abc', userId: 'user-1', patientId: 7, soapNoteId: null, noteStatus: 'pending', goalLinkStatus: 'none' }] })],
    ['an entry with an unknown status', JSON.stringify({ entries: [{ operationKey: '3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59', userId: 'user-1', patientId: 7, soapNoteId: null, noteStatus: 'done', goalLinkStatus: 'none' }] })],
    ['an entry with no patient', JSON.stringify({ entries: [{ operationKey: '3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59', userId: 'user-1', soapNoteId: null, noteStatus: 'pending', goalLinkStatus: 'none' }] })],
  ])('stored content that is %s is treated as absent', (_label, raw) => {
    const store = fakeStore();
    store.setItem(SOAP_SAVE_OPERATION_STORAGE_KEY, raw);
    expect(listSoapSaveOperations(store)).toEqual([]);
    expect(beginSoapSaveOperation(ME, store).operationKey).toMatch(UUID_V4);
  });

  it('a malformed entry does not hide the well-formed ones stored beside it', () => {
    const store = fakeStore();
    const good = beginSoapSaveOperation(ME, store);
    const raw = JSON.parse(store.raw()!);
    raw.entries.unshift({ operationKey: 'abc' }, null, 'text');
    store.setItem(SOAP_SAVE_OPERATION_STORAGE_KEY, JSON.stringify(raw));
    expect(listSoapSaveOperations(store)).toEqual([good]);
    expect(beginSoapSaveOperation(ME, store).operationKey).toBe(good.operationKey);
  });

  it('when storage cannot be used, the keys still survive retries for the life of the page', () => {
    const broken = {
      getItem: () => { throw new Error('storage disabled'); },
      setItem: () => { throw new Error('storage disabled'); },
      removeItem: () => { throw new Error('storage disabled'); },
    };
    const { operationKey } = beginSoapSaveOperation(ME, broken);
    expect(operationKey).toMatch(UUID_V4);
    expect(beginSoapSaveOperation(ME, broken).operationKey).toBe(operationKey);
    expect(markSoapSaveUnconfirmed(operationKey, broken)).toMatchObject({ noteStatus: 'unconfirmed' });
    discardSoapSaveOperation(operationKey, broken);
    expect(beginSoapSaveOperation(ME, broken).operationKey).not.toBe(operationKey);
  });

  it('newOperationKey gives a v4 UUID with or without crypto.randomUUID', () => {
    expect(newOperationKey()).toMatch(UUID_V4);
    const original = globalThis.crypto.randomUUID;
    try {
      (globalThis.crypto as any).randomUUID = undefined;
      const keys = new Set(Array.from({ length: 50 }, () => newOperationKey()));
      expect(keys.size).toBe(50);
      for (const k of keys) expect(k).toMatch(UUID_V4);
    } finally {
      (globalThis.crypto as any).randomUUID = original;
    }
  });
});

describe('sign-out and the stored operations', () => {
  const OTHER_USER = { userId: 'user-2', patientId: 7 };
  /** One stored entry for (user-1, patientId) in the given state, in the real sessionStorage. */
  const stored = (patientId: number, noteStatus: 'pending' | 'unconfirmed' | 'saved', links?: 'none' | 'saved' | 'changed' | 'rejected' | 'unconfirmed') => {
    const op = beginSoapSaveOperation({ userId: 'user-1', patientId });
    if (noteStatus === 'unconfirmed') markSoapSaveUnconfirmed(op.operationKey);
    if (noteStatus === 'saved') {
      markSoapNoteSaved(op.operationKey, 600 + patientId); // links now "pending"
      if (links) settleSoapSaveGoalLinks(op.operationKey, links);
    }
    return op.operationKey;
  };

  it('unresolved means the outcome is still unknown: an open note save, or a saved note whose links are unconfirmed or were in flight', () => {
    const unresolved = (noteStatus: any, goalLinkStatus: any) => soapSaveOperationUnresolved({ noteStatus, goalLinkStatus });
    for (const links of ['none', 'pending', 'saved', 'unconfirmed', 'rejected', 'changed']) {
      expect(unresolved('pending', links)).toBe(true);
      expect(unresolved('unconfirmed', links)).toBe(true);
    }
    expect(unresolved('saved', 'unconfirmed')).toBe(true);
    expect(unresolved('saved', 'pending')).toBe(true);
    for (const links of ['none', 'saved', 'rejected', 'changed']) expect(unresolved('saved', links)).toBe(false);
    // The same line the page draws for a saved note: unresolved exactly when the
    // restored banner shows the links as unconfirmed -- which is when "Start new note" asks first.
    for (const links of ['none', 'pending', 'saved', 'unconfirmed', 'rejected', 'changed'] as const) {
      expect(unresolved('saved', links)).toBe(restoredGoalLinkStatus(links) === 'unconfirmed');
    }
  });

  it.each([
    ['a save whose outcome is unconfirmed', 'unconfirmed', undefined],
    ['a save still pending when the user signs out', 'pending', undefined],
    ['a saved note whose goal links are unconfirmed', 'saved', 'unconfirmed'],
    ['a saved note whose link request was still in flight', 'saved', undefined],
  ] as const)('sign-out keeps %s, unchanged', (_label, noteStatus, links) => {
    const key = stored(7, noteStatus, links);
    const before = findSoapSaveOperationByKey(key);
    window.sessionStorage.setItem('soap-notes-draft', '{"selectedPatient":7}');
    clearSensitiveStorage();
    expect(findSoapSaveOperationByKey(key)).toEqual(before);
    // The clinical draft is still wiped, as before.
    expect(window.sessionStorage.getItem('soap-notes-draft')).toBeNull();
  });

  it.each(['none', 'saved', 'changed', 'rejected'] as const)('sign-out clears a saved entry whose links are settled (%s)', (links) => {
    const key = stored(7, 'saved', links);
    expect(findSoapSaveOperationByKey(key)).not.toBeNull();
    clearSensitiveStorage();
    expect(findSoapSaveOperationByKey(key)).toBeNull();
    expect(window.sessionStorage.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY)).toBeNull();
  });

  it('with several entries stored, sign-out removes the resolved ones and leaves each unresolved one exactly as it was', () => {
    const unconfirmed = stored(7, 'unconfirmed');
    const settled = stored(8, 'saved', 'saved');
    const linksOpen = stored(9, 'saved', 'unconfirmed');
    const noGoals = stored(10, 'saved', 'none');
    const keptBefore = [findSoapSaveOperationByKey(unconfirmed), findSoapSaveOperationByKey(linksOpen)];
    clearSensitiveStorage();
    expect(listSoapSaveOperations()).toEqual(keptBefore);
    expect(findSoapSaveOperationByKey(settled)).toBeNull();
    expect(findSoapSaveOperationByKey(noGoals)).toBeNull();
    // What is left holds the six id / key / status fields and nothing else.
    const raw = JSON.parse(window.sessionStorage.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY)!);
    expect(Object.keys(raw)).toEqual(['entries']);
    for (const entry of raw.entries) {
      expect(Object.keys(entry).sort()).toEqual(['goalLinkStatus', 'noteStatus', 'operationKey', 'patientId', 'soapNoteId', 'userId']);
    }
  });

  it('sign-out, then the same user signs in again: the next Save for that patient sends the original key', () => {
    const key = stored(7, 'unconfirmed');
    clearSensitiveStorage(); // manual sign-out, idle timeout: the same function
    // signed in again as user-1, same tab
    const again = beginSoapSaveOperation({ userId: 'user-1', patientId: 7 });
    expect(again.operationKey).toBe(key);
    expect(again.noteStatus).toBe('unconfirmed');
    expect(listSoapSaveOperations()).toHaveLength(1);
  });

  it("a different user signing in never reuses another user's entry, and does not disturb it", () => {
    const key = stored(7, 'unconfirmed');
    const linksOpen = stored(9, 'saved', 'unconfirmed');
    clearSensitiveStorage();
    const kept = [findSoapSaveOperationByKey(key), findSoapSaveOperationByKey(linksOpen)];
    // user-2 on the same browser tab, same patients
    expect(findSoapSaveOperation(OTHER_USER)).toBeNull();
    expect(findSoapSaveOperation({ userId: 'user-2', patientId: 9 })).toBeNull();
    const theirs = beginSoapSaveOperation(OTHER_USER);
    expect(theirs.operationKey).not.toBe(key);
    expect(theirs).toMatchObject({ userId: 'user-2', patientId: 7, noteStatus: 'pending', soapNoteId: null });
    // user-1's entries are still there, untouched, for when user-1 comes back.
    expect(findSoapSaveOperationByKey(key)).toEqual(kept[0]);
    expect(findSoapSaveOperationByKey(linksOpen)).toEqual(kept[1]);
    expect(beginSoapSaveOperation({ userId: 'user-1', patientId: 7 }).operationKey).toBe(key);
    // user-2 signing out keeps user-1's unresolved entries as well.
    markSoapNoteSaved(theirs.operationKey, 900);
    settleSoapSaveGoalLinks(theirs.operationKey, 'none');
    clearSensitiveStorage();
    expect(listSoapSaveOperations()).toEqual(kept);
  });

  it('sign-out removes stored content that is not a well-formed entry list, and never throws', () => {
    for (const raw of ['not json', '[]', JSON.stringify({ entries: [{ operationKey: 'abc', note: 'CLINICAL TEXT' }] })]) {
      window.sessionStorage.setItem(SOAP_SAVE_OPERATION_STORAGE_KEY, raw);
      expect(() => clearSensitiveStorage()).not.toThrow();
      expect(window.sessionStorage.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY)).toBeNull();
    }
    // A malformed item beside a good unresolved entry: the good one stays, the rest is dropped.
    const key = stored(7, 'unconfirmed');
    const raw = JSON.parse(window.sessionStorage.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY)!);
    raw.entries.push({ operationKey: 'abc', note: 'CLINICAL TEXT' });
    window.sessionStorage.setItem(SOAP_SAVE_OPERATION_STORAGE_KEY, JSON.stringify(raw));
    clearSensitiveStorage();
    expect(window.sessionStorage.getItem(SOAP_SAVE_OPERATION_STORAGE_KEY)).not.toContain('CLINICAL');
    expect(listSoapSaveOperations().map((e) => e.operationKey)).toEqual([key]);
  });

  it('the pruning itself can be pointed at any store and leaves an empty one empty', () => {
    const store = fakeStore();
    pruneSoapSaveOperationsForSignOut(store);
    expect(store.raw()).toBeNull();
    const open = beginSoapSaveOperation(ME, store);
    const done = beginSoapSaveOperation({ userId: 'user-1', patientId: 8 }, store);
    markSoapNoteSaved(done.operationKey, 700, store);
    settleSoapSaveGoalLinks(done.operationKey, 'saved', store);
    pruneSoapSaveOperationsForSignOut(store);
    expect(listSoapSaveOperations(store)).toEqual([open]);
  });

  it('every sign-out path that clears browser storage goes through the one function', () => {
    const src = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');
    const clearing = src('lib/clearSensitiveStorage.ts');
    expect(clearing).toContain('pruneSoapSaveOperationsForSignOut();');
    // The operations key is not in the wipe-everything list.
    expect(clearing).not.toMatch(/SENSITIVE_KEYS = \[[^\]]*soap-save-operation/);
    // Manual sign-out (navigation, MFA screens) and the idle-timeout sign-out call it before leaving.
    expect(src('components/SimpleNavigation.tsx').match(/clearSensitiveStorage\(\); window\.location\.href = '\/api\/logout'/g)).toHaveLength(3);
    expect(src('pages/mfa-challenge.tsx')).toMatch(/clearSensitiveStorage\(\); window\.location\.href = '\/api\/logout'/);
    expect(src('pages/mfa-setup-required.tsx')).toMatch(/clearSensitiveStorage\(\); window\.location\.href = '\/api\/logout'/);
    expect(src('hooks/useIdleTimeout.ts')).toMatch(/clearSensitiveStorage\(\);\s*window\.location\.href = '\/api\/logout'/);
    // Nothing else in the client removes the operations entry or empties sessionStorage.
    expect(src('lib/queryClient.ts')).not.toMatch(/clearSensitiveStorage|sessionStorage\.clear|soap-save-operation/);
  });
});

describe('outcome of a rejected save request', () => {
  const err = (status: number, body: unknown) => new Error(`${status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`);

  it('parseApiError reads the status and JSON body from the request helper\'s error', () => {
    expect(parseApiError(err(409, { code: 'X' }))).toEqual({ status: 409, body: { code: 'X' } });
    expect(parseApiError(err(502, 'Bad Gateway'))).toEqual({ status: 502, body: null });
    expect(parseApiError(new TypeError('Failed to fetch'))).toEqual({ status: null, body: null });
    expect(parseApiError('nope')).toEqual({ status: null, body: null });
  });

  it.each<[string, unknown, SoapSaveFailureKind, number | null]>([
    ['409 SAVE_IN_PROGRESS', err(409, { code: 'SAVE_IN_PROGRESS' }), 'in_progress', null],
    ['409 SAVE_CONTENT_CHANGED', err(409, { code: 'SAVE_CONTENT_CHANGED', soapNoteId: 600 }), 'content_changed', 600],
    ['409 ORIGINAL_REMOVED', err(409, { code: 'ORIGINAL_REMOVED' }), 'original_removed', null],
    ['409 OPERATION_KEY_UNAVAILABLE', err(409, { code: 'OPERATION_KEY_UNAVAILABLE' }), 'key_unavailable', null],
    ['a lost response (network error)', new TypeError('Failed to fetch'), 'unconfirmed', null],
    ['408 request timeout', err(408, { message: 'Request timeout' }), 'unconfirmed', null],
    ['500', err(500, { error: 'Failed to save SOAP note' }), 'unconfirmed', null],
    ['502 with a non-JSON body', err(502, 'Bad Gateway'), 'unconfirmed', null],
    ['a 409 with no known code', err(409, { message: 'conflict' }), 'unconfirmed', null],
    ['503 consent check failed (nothing stored)', err(503, { code: 'CONSENT_VERIFICATION_FAILED' }), 'not_saved', null],
    ['400 validation', err(400, { message: 'note.plan is required' }), 'not_saved', null],
    ['401', err(401, { message: 'Unauthorized' }), 'not_saved', null],
    ['404 patient', err(404, { message: 'Patient not found' }), 'not_saved', null],
    ['429 rate limited', err(429, 'Too many requests'), 'not_saved', null],
  ])('%s -> %s', (_label, error, kind, soapNoteId) => {
    expect(classifySoapSaveError(error)).toEqual({ kind, soapNoteId });
  });

  it('an outright refusal after an earlier attempt with no answer stays "unconfirmed"; definite answers are unaffected', () => {
    const earlier = { earlierAttemptUnconfirmed: true };
    expect(classifySoapSaveError(err(401, { message: 'Unauthorized' }), earlier).kind).toBe('unconfirmed');
    expect(classifySoapSaveError(err(400, { message: 'x' }), earlier).kind).toBe('unconfirmed');
    expect(classifySoapSaveError(err(409, { code: 'SAVE_CONTENT_CHANGED', soapNoteId: 600 }), earlier)).toEqual({ kind: 'content_changed', soapNoteId: 600 });
    expect(classifySoapSaveError(err(409, { code: 'ORIGINAL_REMOVED' }), earlier).kind).toBe('original_removed');
    expect(classifySoapSaveError(err(409, { code: 'SAVE_IN_PROGRESS' }), earlier).kind).toBe('in_progress');
  });

  it('a separate new note is offered only after SAVE_CONTENT_CHANGED or ORIGINAL_REMOVED', () => {
    const kinds: SoapSaveFailureKind[] = ['in_progress', 'unconfirmed', 'content_changed', 'original_removed', 'key_unavailable', 'not_saved'];
    const offered = kinds.filter((kind) => describeSoapSaveFailure({ kind, soapNoteId: null }).offerSeparateSave);
    expect(offered).toEqual(['content_changed', 'original_removed']);
  });

  it('while the outcome is unknown the wording never says "not saved", never suggests a new note, and says checking again is safe', () => {
    for (const kind of ['in_progress', 'unconfirmed'] as const) {
      const m = describeSoapSaveFailure({ kind, soapNoteId: null });
      const text = `${m.title} ${m.message}`.toLowerCase();
      expect(text).not.toMatch(/not saved|was not saved|new note|separate/);
      expect(text).toMatch(/second note/);
      expect(text).toMatch(/save again/);
    }
  });

  it('the definite answers say that nothing new was saved', () => {
    for (const kind of ['content_changed', 'original_removed'] as const) {
      const m = describeSoapSaveFailure({ kind, soapNoteId: 600 });
      expect(m.message).toMatch(/Nothing new was saved/);
      expect(m.message.toLowerCase()).toMatch(/new note/);
    }
    for (const kind of ['key_unavailable', 'not_saved'] as const) {
      const m = describeSoapSaveFailure({ kind, soapNoteId: null });
      expect(m.title).toBe('Note not saved');
      expect(m.message.toLowerCase()).not.toMatch(/new note|separate/);
    }
  });
});

describe('wording for a refused save request and for starting over', () => {
  it('the discard confirmation says the earlier save could not be re-checked and what discarding risks', () => {
    expect(SOAP_SAVE_DISCARD_CONFIRM).toMatch(/earlier save .* could not be re-checked/);
    expect(SOAP_SAVE_DISCARD_CONFIRM).toMatch(/second note/);
    // Where to look for the earlier note: the selected patient's own notes, not the three-row Recent Notes card.
    expect(SOAP_SAVE_DISCARD_CONFIRM).toMatch(/look in the Previous sessions panel under Session Information for this patient first/);
    expect(SOAP_SAVE_DISCARD_CONFIRM).not.toMatch(/Recent Notes/);
    expect(SOAP_SAVE_DISCARD_CONFIRM).toMatch(/Discard this save request and start fresh\?$/);
    expect(SOAP_SAVE_REFUSED_MESSAGE).toMatch(/could not be re-checked/);
    expect(SOAP_SAVE_DISCARD_ACTION).toBe('Discard and start fresh');
    expect(SOAP_SAVE_REFUSED_IDS_DIFFER_NOTE).toMatch(/different user or patient/);
    // Nothing here claims the earlier save did not happen: "nothing was saved" is only ever said of this attempt.
    expect(`${SOAP_SAVE_REFUSED_MESSAGE} ${SOAP_SAVE_DISCARD_CONFIRM}`).not.toMatch(/nothing was saved/i);
    expect(describeSoapSaveFailure({ kind: 'key_unavailable', soapNoteId: null }).message)
      .toBe('This save request could not be used. Nothing was saved by this attempt.');
  });

  it('every pointer to the earlier note names the Previous sessions panel for this patient, not the Recent Notes card', () => {
    const pointer = /in the Previous sessions panel under Session Information for this patient/;
    const changedContent = describeSoapSaveFailure({ kind: 'content_changed', soapNoteId: 600 }).message;
    expect(changedContent).toMatch(/Review the saved note in the Previous sessions panel under Session Information for this patient\./);
    expect(RESTORED_SAVED_NOTE_MESSAGE).toMatch(/Find it in the Previous sessions panel under Session Information for this patient;/);
    for (const text of [changedContent, RESTORED_SAVED_NOTE_MESSAGE, SOAP_SAVE_DISCARD_CONFIRM]) {
      expect(text).toMatch(pointer);
      expect(text).not.toMatch(/Recent Notes/);
    }
  });

  it('the "Start new note" confirmation is about unconfirmed goal links only', () => {
    expect(START_NEW_NOTE_LINKS_UNCONFIRMED_CONFIRM).toMatch(/goal links .* still unconfirmed/);
    expect(START_NEW_NOTE_LINKS_UNCONFIRMED_CONFIRM).toMatch(/Start a new note anyway\?$/);
  });
});

describe('goal links sent with the operation key', () => {
  const entries = [{ goalId: 11, progressNote: 'note one', progressPercentage: 40 }];
  const KEY = '3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59';

  it('the key travels with the link request', async () => {
    const post = vi.fn().mockResolvedValue({});
    expect(await linkGoalProgress(post, 7, entries, KEY)).toBe('saved');
    expect(post).toHaveBeenCalledWith('/api/soap-notes/7/goal-progress', { goalProgressEntries: entries, operationKey: KEY });
  });

  it.each([
    ['404 Goal not found', new Error('404: {"message":"Goal not found"}'), 'rejected'],
    ['409 GOAL_LINKS_CHANGED', new Error('409: {"code":"GOAL_LINKS_CHANGED","message":"x"}'), 'changed'],
    ['409 GOAL_LINKS_IN_PROGRESS', new Error('409: {"code":"GOAL_LINKS_IN_PROGRESS"}'), 'unconfirmed'],
    ['404 SOAP note not found', new Error('404: {"message":"SOAP note not found"}'), 'unconfirmed'],
    ['500', new Error('500: {"message":"Failed to link goal progress"}'), 'unconfirmed'],
    ['a lost response', new TypeError('Failed to fetch'), 'unconfirmed'],
  ])('%s -> %s, one request and no retry', async (_label, rejection, status) => {
    const post = vi.fn().mockRejectedValue(rejection);
    expect(await linkGoalProgress(post, 7, entries, KEY)).toBe(status);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('without a key the same rejections stay "unconfirmed", as before', async () => {
    for (const rejection of [new Error('404: {"message":"Goal not found"}'), new Error('409: {"code":"GOAL_LINKS_CHANGED"}')]) {
      expect(await linkGoalProgress(vi.fn().mockRejectedValue(rejection), 7, entries)).toBe('unconfirmed');
    }
  });

  it('refused and changed links: the note is reported saved, with a warning of its own and never a plain "Saved"', () => {
    const rejected = describeSoapSave({ goalLinkStatus: 'rejected', hasClaim: true });
    expect(rejected.goalLinkWarning).toBe(GOAL_LINKS_REJECTED_WARNING);
    const changed = describeSoapSave({ goalLinkStatus: 'changed', hasClaim: false });
    expect(changed.goalLinkWarning).toBe(GOAL_LINKS_CHANGED_WARNING);
    for (const m of [rejected, changed]) {
      for (const text of [m.toastTitle, m.bannerTitle, m.buttonLabel]) {
        expect(text.toLowerCase()).toContain('note saved');
        expect(text).not.toBe('Saved');
        expect(text).not.toBe('SOAP Note Saved');
      }
      expect(m.goalLinkWarning!).toMatch(/Do not save the note again/);
    }
    expect(GOAL_LINKS_REJECTED_WARNING).toMatch(/Nothing was linked/);
  });

  it('links can be sent again only while they are unconfirmed or were refused', () => {
    expect((['unconfirmed', 'rejected'] as const).map(goalLinksCanRetry)).toEqual([true, true]);
    expect((['none', 'saved', 'changed'] as const).map(goalLinksCanRetry)).toEqual([false, false, false]);
  });
});

describe('the SOAP notes page', () => {
  const page = fs.readFileSync(path.resolve(__dirname, '..', 'pages', 'soap-notes.tsx'), 'utf8');
  const queryClient = fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'queryClient.ts'), 'utf8');

  it('saves through the single keyed request and no longer posts the session and note separately', () => {
    expect(page).toContain('apiRequest("POST", "/api/soap-notes/save", saveBody)');
    expect(page).not.toContain('apiRequest("POST", "/api/sessions", ');
    expect(page).not.toContain('apiRequest("POST", "/api/soap-notes", ');
    // The later claim request is still made, unchanged.
    expect(page).toContain('apiRequest("POST", `/api/sessions/${session.id}/generate-claim`, {})');
  });

  it('the separate-save button is rendered only under the definite-outcome flag', () => {
    const button = page.indexOf('data-testid="button-save-separate-note"');
    expect(button).toBeGreaterThan(-1);
    const guard = page.lastIndexOf('{saveIssueMessages.offerSeparateSave && (', button);
    expect(guard).toBeGreaterThan(-1);
    expect(button - guard).toBeLessThan(600);
    expect(page).toMatch(/const saveAsSeparateNote = \(\) => \{\s*if \(!saveIssue \|\| !saveIssueMessages\?\.offerSeparateSave/);
  });

  it('a stored operation is discarded only by three explicit actions, each naming the one key it removes', () => {
    const calls = [...page.matchAll(/discardSoapSaveOperation\(([^)]*)\)/g)].map((m) => m[1]);
    // discard after a key refusal; separate save after a definite answer; start new note
    expect(calls.sort()).toEqual(['refusedSaveEntry.operationKey', 'saveIssue.operationKey', 'savedNoteInfo.operationKey']);
  });

  it('after a key refusal the discard is offered whether or not the stored ids match, and only after the confirmation', () => {
    // The offer depends on the refusal and on there being a stored entry -- not on the ids.
    expect(page).toMatch(/const refusedSaveEntry =\s*saveIssue\?\.kind === "key_unavailable" && saveIssue\.operationKey\s*\? findSoapSaveOperationByKey\(saveIssue\.operationKey\)\s*: null;/);
    const button = page.indexOf('data-testid="button-discard-save-request"');
    const guard = page.lastIndexOf('{refusedSaveEntry && (', button);
    expect(guard).toBeGreaterThan(-1);
    expect(button - guard).toBeLessThan(900);
    expect(page.slice(guard, button)).not.toMatch(/refusedSaveIdsDiffer &&/);
    // Whether the ids differ only adds a sentence.
    expect(page).toContain('{refusedSaveIdsDiffer ? ` ${SOAP_SAVE_REFUSED_IDS_DIFFER_NOTE}` : ""}');
    // The handler: confirm first, then remove that one entry.
    const handler = page.slice(page.indexOf('const discardRefusedSave = () => {'), page.indexOf('const discardRefusedSave = () => {') + 500);
    const confirmAt = handler.indexOf('if (!window.confirm(SOAP_SAVE_DISCARD_CONFIRM)) return;');
    const discardAt = handler.indexOf('discardSoapSaveOperation(refusedSaveEntry.operationKey);');
    expect(confirmAt).toBeGreaterThan(-1);
    expect(discardAt).toBeGreaterThan(confirmAt);
    expect(handler).not.toMatch(/refusedSaveIdsDiffer/);
    // The re-check of who is signed in is still made on every key refusal.
    expect(page).toMatch(/if \(failure\.kind === "key_unavailable"\) \{[\s\S]{0,400}queryClient\.invalidateQueries\(\{ queryKey: \["\/api\/auth\/user"\] \}\);/);
  });

  it('the stored operation is read back for the user and patient on screen, and nothing is saved without a known user id', () => {
    expect(page).toMatch(/findSoapSaveOperation\(\{ userId: saveUserId, patientId: selectedPatient \}\)/);
    expect(page).toMatch(/\}, \[saveUserId, selectedPatient\]\);/);
    expect(page).not.toContain('"anonymous"');
    expect(page).toContain('const saveUserId = user?.id ? String(user.id) : null;');
    // Every place that starts a save goes through the guarded starter.
    expect(page.match(/createSoapNoteMutation\.mutate\(\)/g)).toHaveLength(1);
    const starter = page.indexOf('const startSave = () => {');
    const onlyMutate = page.indexOf('createSoapNoteMutation.mutate()');
    expect(onlyMutate).toBeGreaterThan(starter);
    expect(onlyMutate - starter).toBeLessThan(400);
    expect(page.slice(starter, onlyMutate)).toContain('if (!saveUserId) {');
  });

  it('"Start new note" asks first only while the saved note\'s goal links are unconfirmed, and not otherwise', () => {
    const button = page.indexOf('data-testid="button-start-new-note"');
    const confirm = page.lastIndexOf('!window.confirm(START_NEW_NOTE_LINKS_UNCONFIRMED_CONFIRM)', button);
    const condition = page.lastIndexOf('savedNoteInfo.goalLinkStatus === "unconfirmed" &&', button);
    expect(confirm).toBeGreaterThan(-1);
    expect(condition).toBeGreaterThan(-1);
    expect(confirm).toBeGreaterThan(condition);
    // The confirmation comes before anything is cleared or discarded.
    expect(page.indexOf('setSelectedPatient(null);', condition)).toBeGreaterThan(confirm);
    expect(page.indexOf('discardSoapSaveOperation(savedNoteInfo.operationKey)', condition)).toBeGreaterThan(confirm);
    // It is the only confirmation in that handler, and it is conditional: a saved
    // note with settled links (none, saved, refused, changed) starts over without a question.
    const handler = page.slice(page.lastIndexOf('onClick={() => {', condition), button);
    expect(handler.match(/window\.confirm\(/g)).toHaveLength(1);
    expect(handler).toMatch(/if \(\s*savedNoteInfo\.goalLinkStatus === "unconfirmed" &&\s*!window\.confirm\(START_NEW_NOTE_LINKS_UNCONFIRMED_CONFIRM\)\s*\) \{\s*return;/);
  });

  it('the page does not write the operation storage entry itself, and the global retry policy is untouched', () => {
    expect(page).not.toContain('soap-save-operation');
    // The save mutation sets no retry option of its own.
    const start = page.indexOf('const createSoapNoteMutation = useMutation({');
    const end = page.indexOf('const retryGoalLinks = async () => {');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(page.slice(start, end)).not.toMatch(/\bretry(Delay)?\s*:/);
    expect(queryClient).toContain('if (failureCount >= 3) return false;');
    expect(queryClient).toMatch(/mutations: \{\s*retry: shouldRetry,/);
  });
});
