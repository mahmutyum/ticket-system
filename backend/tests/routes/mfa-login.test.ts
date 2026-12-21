import { describe, it, expect, vi } from 'vitest';
import { buildTestApp } from '../helpers/app.js';
import { FakeRedis } from '../helpers/fake-redis.js';
import { encrypt } from '../../src/utils/crypto.js';
import { generateTotpSecret, totpCode } from '../../src/utils/totp.js';
import { MAX_ATTEMPTS_PER_CHALLENGE, MAX_FAILURES_PER_ACCOUNT, createMfaChallenge } from '../../src/modules/auth/mfa.js';

/**
 * MFA giriş doğrulaması — kaba kuvvet ve tekrar oynatma.
 */

const auditCreate = vi.fn();
vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: (a: unknown) => auditCreate(a) } } }));
vi.mock('../../src/jobs/queue.js', () => ({ queueEmail: vi.fn(), queueSms: vi.fn(), queueWebhookDelivery: vi.fn() }));
vi.mock('../../src/modules/auth/session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/auth/session.js')>()),
  issueSession: vi.fn(async () => ({
    accessToken: 'acc',
    mfaWarningEnabled: true, mfaSetupRequired: false,
    user: { id: 'staff-1', email: 'a@x.com', fullName: 'A', role: 'admin', department: null, avatarUrl: null, mfaEnabled: true, locale: 'tr' },
  })),
}));

const secret = generateTotpSecret();
const STAFF = { id: 'staff-1', email: 'a@x.com', isActive: true, mfaEnabled: true, mfaSecretEnc: encrypt(secret) };

async function makeApp(redis: FakeRedis) {
  const prisma = { staff: { findUnique: vi.fn(async () => STAFF) } };
  const app = buildTestApp(prisma, redis);
  const { authRoutes } = await import('../../src/modules/auth/auth.routes.js');
  app.register(authRoutes, { prefix: '/auth' });
  await app.ready();
  return app;
}

const verify = (app: any, challenge: string, code: string) =>
  app.inject({ method: 'POST', url: '/auth/staff/mfa/verify-login', payload: { challenge, code } });

const wrongCode = () => (Number(totpCode(secret)) + 500_000) % 1_000_000;

describe('POST /auth/staff/mfa/verify-login', () => {
  it('doğru kod oturum açar, aynı kod ikinci kez kullanılamaz', async () => {
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    const code = totpCode(secret);
    const c1 = await createMfaChallenge(redis as any, STAFF.id);
    expect((await verify(app, c1, code)).statusCode).toBe(200);
    const c2 = await createMfaChallenge(redis as any, STAFF.id);
    expect((await verify(app, c2, code)).statusCode).toBe(401);
  });

  it(`challenge ${MAX_ATTEMPTS_PER_CHALLENGE} hatalı denemeden sonra silinir ve denetime yazılır`, async () => {
    auditCreate.mockClear();
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    const challenge = await createMfaChallenge(redis as any, STAFF.id);
    for (let i = 0; i < MAX_ATTEMPTS_PER_CHALLENGE; i++) {
      expect((await verify(app, challenge, String(wrongCode()).padStart(6, '0'))).statusCode).toBe(401);
    }
    // Challenge artık yok: doğru kod bile kabul edilmez.
    const res = await verify(app, challenge, totpCode(secret));
    expect(res.statusCode).toBe(401);
    expect(auditCreate).toHaveBeenCalledTimes(MAX_ATTEMPTS_PER_CHALLENGE);
    expect(auditCreate.mock.calls[0][0].data.action).toBe('mfa_failed');
  });

  it(`hesap ${MAX_FAILURES_PER_ACCOUNT} hatadan sonra yeni challenge'larla da kilitli kalır`, async () => {
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    for (let i = 0; i < MAX_FAILURES_PER_ACCOUNT; i++) {
      const c = await createMfaChallenge(redis as any, STAFF.id);
      await verify(app, c, String(wrongCode()).padStart(6, '0'));
    }
    const c = await createMfaChallenge(redis as any, STAFF.id);
    const res = await verify(app, c, totpCode(secret));
    expect(res.statusCode).toBe(429);
  });
});
