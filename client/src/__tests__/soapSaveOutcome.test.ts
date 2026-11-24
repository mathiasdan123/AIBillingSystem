/**
 * Saving a SOAP note and linking its goal progress are separate outcomes.
 * A rejected link request does not tell the client what the server stored
 * (the response may be lost after the write; an error status alone is not
 * proof that nothing was written), so it is reported as UNCONFIRMED: the
 * note-save result is kept, and the wording neither says the links were
 * saved nor that they were not.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  GOAL_LINKS_UNCONFIRMED_WARNING,
  describeSoapSave,
  linkGoalProgress,
  saveNoteThenLinkGoals,
} from '@/lib/soapSaveOutcome';

const entries = [
  { goalId: 11, goalDescription: 'first', progressNote: 'note one', progressPercentage: 40 },
  { goalId: 12, goalDescription: 'second', progressNote: 'note two', progressPercentage: 0 },
];

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  consoleError.mockRestore();
});

describe('saveNoteThenLinkGoals', () => {
  it('note saved and goals linked: one link request carrying only the link fields', async () => {
    const saveNote = vi.fn().mockResolvedValue({ id: 7 });
    const post = vi.fn().mockResolvedValue({});

    const result = await saveNoteThenLinkGoals(saveNote, post, entries);

    expect(result).toEqual({ savedSoapNote: { id: 7 }, goalLinkStatus: 'saved' });
    expect(saveNote).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/api/soap-notes/7/goal-progress', {
      goalProgressEntries: [
        { goalId: 11, progressNote: 'note one', progressPercentage: 40 },
        { goalId: 12, progressNote: 'note two', progressPercentage: 0 },
      ],
    });
  });

  // Whatever the rejection looks like, the client cannot tell from it what
  // was stored. Each case keeps the note-save result and reports the links
  // as unconfirmed. Within one invocation the helper sends one note save and
  // one link request (this says nothing about retries by the caller).
  it.each([
    ['a network-style rejection (no response received)', new TypeError('Failed to fetch')],
    ['a server-error rejection', new Error('500: {"message":"Failed to link goal progress"}')],
    ['a client-error rejection', new Error('404: {"message":"Goal not found"}')],
  ])('note saved, link request rejected by %s: note result kept, links unconfirmed', async (_label, rejection) => {
    const saveNote = vi.fn().mockResolvedValue({ id: 7 });
    const post = vi.fn().mockRejectedValue(rejection);

    const result = await saveNoteThenLinkGoals(saveNote, post, entries);

    expect(result.savedSoapNote).toEqual({ id: 7 });
    expect(result.goalLinkStatus).toBe('unconfirmed');
    expect(saveNote).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);

    const messages = describeSoapSave({ goalLinkStatus: result.goalLinkStatus, hasClaim: false });
    expect(messages.linksUnconfirmed).toBe(true);
    expect(messages.goalLinkWarning).toBe(GOAL_LINKS_UNCONFIRMED_WARNING);
  });

  it('note save fails: rejects, and no goal link is attempted', async () => {
    const saveNote = vi.fn().mockRejectedValue(new Error('500: {"message":"Failed to create SOAP note"}'));
    const post = vi.fn();

    await expect(saveNoteThenLinkGoals(saveNote, post, entries)).rejects.toThrow('500');
    expect(saveNote).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it('no goals tracked: nothing to link, and no request is made', async () => {
    const post = vi.fn();
    const result = await saveNoteThenLinkGoals(async () => ({ id: 7 }), post, []);
    expect(result.goalLinkStatus).toBe('none');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('linkGoalProgress', () => {
  it('reports "unconfirmed" when goals were tracked but the saved note has no id to link to', async () => {
    const post = vi.fn();
    expect(await linkGoalProgress(post, undefined, entries)).toBe('unconfirmed');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('describeSoapSave', () => {
  it('links saved (or none tracked): the plain saved wording and no warning', () => {
    for (const goalLinkStatus of ['saved', 'none'] as const) {
      expect(describeSoapSave({ goalLinkStatus, hasClaim: false })).toEqual({
        linksUnconfirmed: false,
        toastTitle: 'SOAP Note Saved',
        bannerTitle: 'SOAP Note Saved',
        buttonLabel: 'Saved',
        goalLinkWarning: null,
      });
    }
    expect(describeSoapSave({ goalLinkStatus: 'saved', hasClaim: true }).toastTitle).toBe('SOAP Note Saved & Claim Created');
  });

  it('links unconfirmed: says the note saved, says the links are unconfirmed, and claims nothing either way', () => {
    for (const hasClaim of [true, false]) {
      const m = describeSoapSave({ goalLinkStatus: 'unconfirmed', hasClaim });
      expect(m.linksUnconfirmed).toBe(true);

      // never an unqualified saved message
      for (const text of [m.toastTitle, m.bannerTitle, m.buttonLabel]) {
        expect(text).not.toBe('Saved');
        expect(text).not.toBe('SOAP Note Saved');
        expect(text).not.toBe('SOAP Note Saved & Claim Created');
        expect(text.toLowerCase()).toContain('note saved');
        expect(text.toLowerCase()).toContain('goal links unconfirmed');
      }

      expect(m.goalLinkWarning).toBe(
        "The note was saved, but we couldn't confirm whether its goal links were saved. " +
          "Check the saved note's links in Treatment Plans before taking further action. " +
          'Do not save the note again just to retry linking.',
      );

      // The only statement about the links is that they could not be
      // confirmed: no claim that they were not saved...
      expect(m.goalLinkWarning).toContain("couldn't confirm whether its goal links were saved");
      for (const text of [m.toastTitle, m.bannerTitle, m.buttonLabel, m.goalLinkWarning ?? '']) {
        expect(text.toLowerCase()).not.toMatch(/links (were|are) not saved|links not saved|no goal links|not linked|were not saved/);
      }
      // ...and none that they were.
      for (const text of [m.toastTitle, m.bannerTitle, m.buttonLabel]) {
        expect(text.toLowerCase()).not.toMatch(/links (were |are )?saved/);
      }
    }
  });
});
