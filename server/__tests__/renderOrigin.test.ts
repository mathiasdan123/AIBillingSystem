import { describe, it, expect } from 'vitest';
import { isRenderHostedOrigin } from '../utils/renderOrigin';

describe('isRenderHostedOrigin', () => {
  it.each(['https://my-app.onrender.com', 'https://my-app.onrender.com:443', 'https://a.b.onrender.com'])(
    'accepts %s',
    (origin) => {
      expect(isRenderHostedOrigin(origin)).toBe(true);
    },
  );

  it.each([
    ['a host that only contains the text', 'https://my-app.onrender.com.example.org'],
    ['the text in the path', 'https://example.org/.onrender.com'],
    ['the text before the real host', 'https://x.onrender.com@example.org'],
    ['a host that ends with the text but has no dot before it', 'https://notonrender.com'],
    ['the bare domain', 'https://onrender.com'],
    ['plain http', 'http://my-app.onrender.com'],
    ['something that is not a URL', '.onrender.com'],
    ['an empty string', ''],
  ])('refuses %s', (_label, origin) => {
    expect(isRenderHostedOrigin(origin)).toBe(false);
  });

  it('refuses a value that is not text', () => {
    expect(isRenderHostedOrigin(undefined)).toBe(false);
    expect(isRenderHostedOrigin(['https://my-app.onrender.com'])).toBe(false);
  });
});
