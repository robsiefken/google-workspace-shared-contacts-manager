import { describe, expect, it } from 'vitest';
import { createSessionToken, readCookie, sessionCookie, sessionTokenHash } from '../src/auth';

describe('sessions', () => {
  it('creates random session tokens', () => {
    const first = createSessionToken();
    const second = createSessionToken();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toBe(second);
  });

  it('stores only a hash of the session token', async () => {
    const token = createSessionToken();
    const hash = await sessionTokenHash(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(token);
    expect(await sessionTokenHash(token)).toBe(hash);
    expect(await sessionTokenHash(createSessionToken())).not.toBe(hash);
  });

  it('builds the session cookie attributes and reads cookies', () => {
    const secure = sessionCookie('abc', 3600, true);
    expect(secure).toContain('contacts_session=abc');
    expect(secure).toContain('HttpOnly');
    expect(secure).toContain('SameSite=Lax');
    expect(secure).toContain('Path=/');
    expect(secure).toContain('Max-Age=3600');
    expect(secure).toContain('Secure');
    expect(sessionCookie('', 0, false)).not.toContain('Secure');

    const request = new Request('https://app.example/', { headers: { Cookie: 'theme=dark; contacts_session=abc' } });
    expect(readCookie(request, 'contacts_session')).toBe('abc');
    expect(readCookie(request, 'missing')).toBeNull();
  });
});
