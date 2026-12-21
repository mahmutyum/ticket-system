import { describe, it, expect } from 'vitest';
import { chainHash, stableStringify } from '../../src/services/audit-chain.js';

/**
 * Denetim zinciri özeti. Zincirin tamamı (mühürleme, doğrulama, budama) gerçek
 * Postgres ister — bkz. tests/integration/audit.integration.ts.
 */
const key = Buffer.alloc(32, 7);
const row = {
  id: 'a1', entityType: 'credential', entityId: 'c1', action: 'credential_reveal',
  changes: { title: 'Root', nested: { b: 1, a: 2 } }, performedBy: 'admin@x.com', ipAddress: '10.0.0.1',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
};

describe('audit-chain özeti', () => {
  it('anahtar sırası özeti değiştirmez (jsonb sırayı korumaz)', () => {
    expect(stableStringify({ b: 1, a: { d: 1, c: 2 } })).toBe(stableStringify({ a: { c: 2, d: 1 }, b: 1 }));
    const shuffled = { ...row, changes: { nested: { a: 2, b: 1 }, title: 'Root' } };
    expect(chainHash(key, 1, '', shuffled)).toBe(chainHash(key, 1, '', row));
  });

  it('herhangi bir alan, sıra numarası ya da önceki özet değişirse özet değişir', () => {
    const base = chainHash(key, 5, 'prev', row);
    expect(chainHash(key, 6, 'prev', row)).not.toBe(base);
    expect(chainHash(key, 5, 'other', row)).not.toBe(base);
    expect(chainHash(key, 5, 'prev', { ...row, performedBy: 'attacker@x.com' })).not.toBe(base);
    expect(chainHash(key, 5, 'prev', { ...row, changes: { title: 'Root', nested: { b: 1, a: 3 } } })).not.toBe(base);
    expect(chainHash(key, 5, 'prev', { ...row, ipAddress: null })).not.toBe(base);
    expect(chainHash(key, 5, 'prev', { ...row, createdAt: new Date('2026-12-01T10:00:00.001Z') })).not.toBe(base);
  });

  it('anahtar olmadan aynı özet üretilemez (HMAC)', () => {
    expect(chainHash(Buffer.alloc(32, 8), 5, 'prev', row)).not.toBe(chainHash(key, 5, 'prev', row));
  });
});
