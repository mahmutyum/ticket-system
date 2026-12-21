import { describe, it, expect, vi } from 'vitest';
import bcrypt from 'bcrypt';
import { buildTestApp } from '../helpers/app.js';
import { FakeRedis } from '../helpers/fake-redis.js';

/**
 * Giriş kilidi: (e-posta, IP) başına 5 hata yalnızca o IP'yi kilitler; hesap
 * geneli kilit 50 hatada devreye girer. Eskiden e-postayı bilen herkes 5 yanlış
 * parolayla hesabı herkes için kilitleyebiliyordu.
 */

vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: vi.fn() } } }));
vi.mock('../../src/jobs/queue.js', () => ({ queueEmail: vi.fn(), queueSms: vi.fn(), queueWebhookDelivery: vi.fn() }));
vi.mock('../../src/modules/auth/session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/auth/session.js')>()),
  issueSession: vi.fn(async () => ({
    accessToken: 'acc', mfaWarningEnabled: true, mfaSetupRequired: false,
    user: { id: 'staff-1', email: 'admin@x.com', fullName: 'A', role: 'admin', department: null, avatarUrl: null, mfaEnabled: false, locale: 'tr' },
  })),
}));

const hash = await bcrypt.hash('right-password', 4);

async function makeApp(redis: FakeRedis) {
  const prisma = {
    staff: { findUnique: vi.fn(async () => ({ id: 'staff-1', email: 'admin@x.com', role: 'admin', isActive: true, passwordHash: hash, mfaEnabled: false })) },
  };
  const app = buildTestApp(prisma, redis);
  const { authRoutes } = await import('../../src/modules/auth/auth.routes.js');
  app.register(authRoutes, { prefix: '/auth' });
  await app.ready();
  return app;
}

const login = (app: any, password: string, ip: string) => app.inject({
  method: 'POST', url: '/auth/staff/login', remoteAddress: ip,
  payload: { email: 'admin@x.com', password },
});

describe('giriş kilidi', () => {
  it('saldırganın IP\'si kilitlenir, meşru kullanıcı başka IP\'den girebilir', async () => {
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    for (let i = 0; i < 5; i++) expect((await login(app, 'wrong', '203.0.113.9')).statusCode).toBe(401);
    expect((await login(app, 'right-password', '203.0.113.9')).statusCode).toBe(429);
    expect((await login(app, 'right-password', '198.51.100.7')).statusCode).toBe(200);
  });

  it('hesap geneli sınır (50) aşılınca her IP\'den kilitli', async () => {
    const redis = new FakeRedis();
    const app = await makeApp(redis);
    await redis.set('login:fail:admin@x.com', '50');
    expect((await login(app, 'right-password', '198.51.100.7')).statusCode).toBe(429);
  });
});
