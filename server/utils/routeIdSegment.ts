/**
 * How a router-level `/:id` guard reads the first path segment.
 *
 * A guard and the handler behind it each turn the segment into a number, and
 * they do not all do it the same way (parseInt with a radix, parseInt
 * without one, Number). A segment the two read differently lets the handler
 * act on a record the guard never looked at. So a guard accepts exactly one
 * spelling of an id, the plain decimal one every parser agrees on, and
 * refuses any other segment that some parser could still read as a number.
 * A segment no parser reads as a number is a sibling route's name
 * (`/bulk-submit`, `/analytics/...`) and is let through.
 */
export type IdSegment =
  | { kind: 'id'; id: number }
  | { kind: 'name' }
  | { kind: 'malformed' };

const PLAIN_DECIMAL_ID = /^[1-9][0-9]{0,15}$/;

export function classifyIdSegment(raw: unknown): IdSegment {
  if (typeof raw !== 'string') return { kind: 'malformed' };
  if (PLAIN_DECIMAL_ID.test(raw)) {
    const id = Number(raw);
    return Number.isSafeInteger(id) ? { kind: 'id', id } : { kind: 'malformed' };
  }
  if (raw.trim() === '') return { kind: 'malformed' };
  const readsAsNumber =
    // eslint-disable-next-line radix -- on purpose: this is how a handler without a radix reads it
    !Number.isNaN(parseInt(raw)) || !Number.isNaN(parseFloat(raw)) || !Number.isNaN(Number(raw));
  return readsAsNumber ? { kind: 'malformed' } : { kind: 'name' };
}
