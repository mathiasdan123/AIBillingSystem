import { describe, it, expect } from 'vitest';
import { classifyIdSegment } from '../utils/routeIdSegment';

describe('classifyIdSegment', () => {
  it.each(['1', '42', '1006', '9007199254740991'])('"%s" is an id', (raw) => {
    expect(classifyIdSegment(raw)).toEqual({ kind: 'id', id: Number(raw) });
  });

  it.each([
    'bulk-submit', 'batch-submit', 'analytics', 'search', 'series', 'recurring', 'auth-coverage', 'bulk-eligibility', 'e5', 'x42', 'NaN', 'undefined',
  ])('"%s" is a sibling route name', (raw) => {
    expect(classifyIdSegment(raw)).toEqual({ kind: 'name' });
  });

  // Every one of these is read as a number by at least one of parseInt(x),
  // parseInt(x, 10), parseFloat(x) or Number(x), and not as the same number
  // by all of them, or not spelled the one accepted way.
  it.each([
    '0', '00', '042', '0x2A', '0X2a', '0x0', '0b101010', '0o52', '-42', '+42', ' 42', '42 ', '\t42', '42abc', '42.0', '42.5', '.5',
    '4.2e1', '4e1', '1e3', '1_000', 'Infinity', '-Infinity', '', ' ', '9007199254740993', '99999999999999999999',
  ])('"%s" is refused', (raw) => {
    expect(classifyIdSegment(raw)).toEqual({ kind: 'malformed' });
  });

  it('anything that is not a string is refused', () => {
    for (const raw of [undefined, null, 42, ['42'], { id: 42 }]) {
      expect(classifyIdSegment(raw)).toEqual({ kind: 'malformed' });
    }
  });

  it('an accepted id reads the same under every parser a handler might use', () => {
    for (const raw of ['1', '42', '1006', '123456789']) {
      const seg = classifyIdSegment(raw);
      expect(seg.kind).toBe('id');
      // eslint-disable-next-line radix
      expect([parseInt(raw), parseInt(raw, 10), parseFloat(raw), Number(raw), +raw]).toEqual(Array(5).fill((seg as any).id));
    }
  });
});
