import { describe, expect, it } from 'vitest';
import { parseTVLink, tvLink } from './tvLink';

describe('TV pairing camera links', () => {
  it('uses a normal HTTPS URL and keeps the pairing code in its fragment', () => {
    const address = tvLink('https://den.example', 'ABCD-EFGH-JKLM');
    expect(address).toBe('https://den.example/settings#tv=ABCDEFGHJKLM');
    expect(parseTVLink(address)).toBe('ABCDEFGHJKLM');
  });

  it('refuses malformed and unrelated links', () => {
    expect(parseTVLink('https://den.example/settings#other=ABCDEFGHJKLM')).toBeNull();
    expect(parseTVLink('https://den.example/settings#tv=short')).toBeNull();
    expect(() => tvLink('https://den.example', 'short')).toThrow('invalid TV pairing code');
  });
});
