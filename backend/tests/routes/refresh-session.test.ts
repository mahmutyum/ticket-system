import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { buildTestApp } from '../helpers/app.js';
import { FakeRedis } from '../helpers/fake-redis.js';
import { config } from '../../src/config/index.js';
import { generateTokens, refreshKey } from '../../src/plugins/auth.js';
import { SESSION_MAX_AGE_SECONDS, refreshPrevKey } from '../../src/modules/auth/session.js';

/**
 * POST /auth/staff/refresh — mutlak oturum ömrü ve döndürülmüş refresh token'ın
 * yeniden kullanımında oturumun kapatılması.
 */

const auditCreate = vi.fn();
vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: (a: unknown) => auditCreate(a) } } }));
vi.mock('../../src/jobs/queue.js', () => ({ queueEmail: vi.fn(), queueSms: vi.fn(), queueWebhookDelivery: vi.fn() }));

const STAFF = {
  id: 'staff-1', email: 'a@x.com', role: 'admin', isActive: true, fullName: 'A', department: null,
  avatarUrl: null, mfaEnabled: false, locale: 'tr',
};

async function makeApp(redis: FakeRedis) {
  const prisma = {
    staff: { findUnique: vi.fn(async () => STAFF) },
    // Yenileme `mfaSetupRequired` için giriş ayarını okur (varsayılan: zorunluluk yok).
    systemSetting: { findUnique: vi.fn(async () => null) },
  };
  const app = buildTestApp(prisma, redis);
  const { authRoutes } = await import('../../src/modules/auth/auth.routes.js');
  app.register(authRoutes, { prefix: '/auth' });
  await app.ready();
  return app;
}

const refresh = (app: Awaited<ReturnType<typeof makeApp>>, token: string) =>
  app.inject({ method: 'POST', url: '/auth/staff/refresh', payload: {}, cookies: { refresh_token: token } });
const cookieOf = (res: { cookies: Array<{ name: string; value: string }> }) => res.cookies.find((c) => c.name === 'refresh_token')!.value;

describe('refresh rotasyonu', () => {
  beforeEach(() => auditCreate.mockClear());

  it('rotasyonla döner; eski token yarış penceresinde tekrar döndürmeden kabul edilir', async () => {
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    const first = generateTokens({ id: STAFF.id, email: STAFF.email, role: 'admin', mfa: false }, 'sid1').refreshToken;
    await redis.set(refreshKey(STAFF.id, 'sid1'), first);

    const r1 = await refresh(app, first);
    expect(r1.statusCode, r1.body).toBe(200);
    const second = cookieOf(r1);
    expect(second).not.toBe(first);
    expect(await redis.get(refreshKey(STAFF.id, 'sid1'))).toBe(second);

    // Başka sekme aynı anda eski token'la geldi: oturum bozulmaz, güncel token verilir.
    const r2 = await refresh(app, first);
    expect(r2.statusCode).toBe(200);
    expect(cookieOf(r2)).toBe(second);
    expect(await redis.get(refreshKey(STAFF.id, 'sid1'))).toBe(second);
  });

  it('pencere dışında eski token yeniden kullanılırsa oturum kapatılır ve denetime yazılır', async () => {
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    const first = generateTokens({ id: STAFF.id, email: STAFF.email, role: 'admin', mfa: false }, 'sid1').refreshToken;
    await redis.set(refreshKey(STAFF.id, 'sid1'), first);
    const second = cookieOf(await refresh(app, first));
    await redis.del(refreshPrevKey(STAFF.id, 'sid1')); // yarış penceresi doldu

    expect((await refresh(app, first)).statusCode).toBe(401);
    expect(await redis.get(refreshKey(STAFF.id, 'sid1'))).toBeNull();
    // Meşru (güncel) token da artık geçersiz — hangisinin çalındığı bilinemez.
    expect((await refresh(app, second)).statusCode).toBe(401);
    expect(auditCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'refresh_token_reuse' }) }));
  });

  it('mutlak ömür dolan oturum yenilenemez', async () => {
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    const start = Math.floor(Date.now() / 1000) - SESSION_MAX_AGE_SECONDS - 10;
    const token = jwt.sign({ id: STAFF.id, email: STAFF.email, role: 'admin', type: 'refresh', sid: 'old', sst: start }, config.JWT_REFRESH_SECRET, { expiresIn: '7d' });
    await redis.set(refreshKey(STAFF.id, 'old'), token);
    expect((await refresh(app, token)).statusCode).toBe(401);
    expect(await redis.get(refreshKey(STAFF.id, 'old'))).toBeNull();
  });

  it('oturum başlangıcı rotasyonda taşınır', async () => {
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    const start = Math.floor(Date.now() / 1000) - 1000;
    const token = generateTokens({ id: STAFF.id, email: STAFF.email, role: 'admin', mfa: false }, 'sid2', start).refreshToken;
    await redis.set(refreshKey(STAFF.id, 'sid2'), token);
    const next = cookieOf(await refresh(app, token));
    expect((jwt.decode(next) as { sst: number }).sst).toBe(start);
  });
});
