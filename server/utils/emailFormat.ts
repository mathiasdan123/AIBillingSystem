/**
 * One shared check for "does this look like an email address".
 *
 * The length is checked before the pattern, and the pattern reads each
 * character once: the part after the @ is dot-separated labels that cannot
 * themselves contain a dot, so there is only one way to match any input.
 */

/** The longest address a mail server will accept. */
export const MAX_EMAIL_LENGTH = 254;

const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

export function looksLikeEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_EMAIL_LENGTH && EMAIL_SHAPE.test(value);
}
