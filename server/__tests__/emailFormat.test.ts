import { describe, it, expect } from 'vitest';
import { looksLikeEmail, MAX_EMAIL_LENGTH } from '../utils/emailFormat';

describe('looksLikeEmail', () => {
  it.each([
    'a@b.co',
    'first.last@example.com',
    'name+tag@mail.example.org',
    'billing@clinic-name.example',
  ])('accepts %s', (value) => {
    expect(looksLikeEmail(value)).toBe(true);
  });

  it.each([
    ['no @', 'example.com'],
    ['no dot after the @', 'name@example'],
    ['two @ signs', 'a@b@example.com'],
    ['a space', 'na me@example.com'],
    ['a line break', 'name@example.com\nbcc: other@example.com'],
    ['an empty label', 'name@example..com'],
    ['a leading dot after the @', 'name@.example.com'],
    ['a trailing dot', 'name@example.com.'],
    ['nothing before the @', '@example.com'],
    ['an empty string', ''],
  ])('refuses a value with %s', (_label, value) => {
    expect(looksLikeEmail(value)).toBe(false);
  });

  it.each([[undefined], [null], [42], [{}], [['a@b.co']]])('refuses a value that is not text: %j', (value) => {
    expect(looksLikeEmail(value)).toBe(false);
  });

  it('accepts an address at the length limit and refuses one character more', () => {
    const domain = '@example.com';
    const atLimit = 'a'.repeat(MAX_EMAIL_LENGTH - domain.length) + domain;
    expect(atLimit).toHaveLength(MAX_EMAIL_LENGTH);
    expect(looksLikeEmail(atLimit)).toBe(true);
    expect(looksLikeEmail('a' + atLimit)).toBe(false);
  });

  it('answers at once for a very long value built to slow a pattern down', () => {
    const hostile = 'a@' + 'a.'.repeat(200_000) + '!@';
    const started = Date.now();
    expect(looksLikeEmail(hostile)).toBe(false);
    expect(Date.now() - started).toBeLessThan(50);
  });
});
