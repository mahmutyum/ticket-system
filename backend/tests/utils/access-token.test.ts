import { describe, it, expect, vi } from 'vitest';
import {
  accessTokenMatches, hashAccessToken, newAccessToken, openAccessToken, sealAccessToken, sealLegacyAccessTokens,
} from '../../src/utils/access-token.js';

/**
 * Public takip token'ı düz metin saklanmaz (v1.4): arama özeti + şifreli kopya.
 */
describe('access-token', () => {
  it('yeni token: ham değer saklanan alanların hiçbirinde görünmez, geri açılabilir', () => {
    const { token, accessTokenHash, accessTokenEnc } = newAccessToken();
    expect(token).toHaveLength(32);
    expect(accessTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(accessTokenHash).not.toContain(token);
    expect(accessTokenEnc).not.toContain(token);
    expect(openAccessToken({ accessTokenEnc })).toBe(token);
    expect(hashAccessToken(token)).toBe(accessTokenHash);
  });

  it('özet deterministik, şifreli kopya her seferinde farklıdır (rastgele IV)', () => {
    const a = sealAccessToken('tok');
    const b = sealAccessToken('tok');
    expect(a.accessTokenHash).toBe(b.accessTokenHash);
    expect(a.accessTokenEnc).not.toBe(b.accessTokenEnc);
  });

  it('eşleşme yalnızca doğru token için true', () => {
    const { accessTokenHash } = sealAccessToken('dogru-token');
    expect(accessTokenMatches(accessTokenHash, 'dogru-token')).toBe(true);
    expect(accessTokenMatches(accessTokenHash, 'yanlis-token')).toBe(false);
    expect(accessTokenMatches('bozuk', 'dogru-token')).toBe(false);
  });

  it('eski düz metin satırları şifreler, eski sütunu boşaltır ve idempotenttir', async () => {
    const rows = [
      { id: 't1', legacyAccessToken: 'eski-1' as string | null, accessTokenEnc: '' },
      { id: 't2', legacyAccessToken: 'eski-2' as string | null, accessTokenEnc: '' },
    ];
    const prisma = {
      ticket: {
        findMany: vi.fn(async () => rows.filter((r) => r.legacyAccessToken !== null).map((r) => ({ id: r.id, legacyAccessToken: r.legacyAccessToken }))),
        update: vi.fn(async ({ where, data }: any) => { Object.assign(rows.find((r) => r.id === where.id)!, data); }),
      },
    };
    expect(await sealLegacyAccessTokens(prisma as any)).toBe(2);
    expect(rows.every((r) => r.legacyAccessToken === null)).toBe(true);
    expect(openAccessToken(rows[0])).toBe('eski-1');
    expect(await sealLegacyAccessTokens(prisma as any)).toBe(0);
  });
});
