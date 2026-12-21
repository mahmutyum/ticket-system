import { describe, it, expect, vi } from 'vitest';
import bcrypt from 'bcrypt';
import { buildTestApp, authHeader } from '../helpers/app.js';
import { FakeRedis } from '../helpers/fake-redis.js';
import { encrypt } from '../../src/utils/crypto.js';
import { generateTotpSecret, totpCode } from '../../src/utils/totp.js';

/**
 * MFA etkinleştirme: parola zorunlu, etkin MFA ezilmez, diğer oturumlar kapanır.
 */

vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: vi.fn() } } }));
vi.mock('../../src/jobs/queue.js', () => ({ queueEmail: vi.fn(), queueSms: vi.fn(), queueWebhookDelivery: vi.fn() }));

const PASSWORD = 'correct horse battery';
const hash = await bcrypt.hash(PASSWORD, 4);

async function makeApp(redis: FakeRedis, mfaEnabled = false) {
  const update = vi.fn(async () => ({}));
  const prisma = {
    staff: {
      findUnique: vi.fn(async () => ({ id: 'staff-1', email: 'admin@test.local', passwordHash: hash, mfaEnabled, mfaSecretEnc: null })),
      update,
    },
  };
  const app = buildTestApp(prisma, redis);
  const { authRoutes } = await import('../../src/modules/auth/auth.routes.js');
  app.register(authRoutes, { prefix: '/auth' });
  await app.ready();
  return { app, update };
}

async function pendingSetup(redis: FakeRedis) {
  const secret = generateTotpSecret();
  await redis.set('mfa:setup:staff-1', encrypt(secret));
  return secret;
}

const enable = (app: any, body: object) =>
  app.inject({ method: 'POST', url: '/auth/staff/mfa/enable', headers: authHeader('admin'), payload: body });

describe('POST /auth/staff/mfa/enable', () => {
  it('parola olmadan reddedilir', async () => {
    const redis = new FakeRedis();
    const { app, update } = await makeApp(redis);
    const secret = await pendingSetup(redis);
    // Şema doğrulaması (test uygulamasında hata işleyici yok → 4xx/5xx; asıl
    // denetim aşağıda: yanlış parola 400 ve hiçbir şey yazılmaz).
    expect((await enable(app, { code: totpCode(secret) })).statusCode).not.toBe(200);
    expect((await enable(app, { code: totpCode(secret), password: 'wrong' })).statusCode).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it('doğru parola + kodla etkinleşir, diğer oturumlar kapanır, mevcut oturum kalır', async () => {
    const redis = new FakeRedis();
    const { app, update } = await makeApp(redis);
    const secret = await pendingSetup(redis);
    await redis.set('refresh:staff-1:test-session', 'current');
    await redis.set('refresh:staff-1:other', 'other');
    const res = await enable(app, { code: totpCode(secret), password: PASSWORD });
    expect(res.statusCode, res.body).toBe(200);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ mfaEnabled: true }) }));
    expect(await redis.get('refresh:staff-1:test-session')).toBe('current');
    expect(await redis.get('refresh:staff-1:other')).toBeNull();
  });

  it('etkin MFA yeni sırla ezilemez (setup ve enable 409)', async () => {
    const redis = new FakeRedis();
    const { app, update } = await makeApp(redis, true);
    const setup = await app.inject({ method: 'POST', url: '/auth/staff/mfa/setup', headers: authHeader('admin') });
    expect(setup.statusCode).toBe(409);
    const secret = await pendingSetup(redis);
    expect((await enable(app, { code: totpCode(secret), password: PASSWORD })).statusCode).toBe(409);
    expect(update).not.toHaveBeenCalled();
  });
});
