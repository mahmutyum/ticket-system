import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { buildTestApp } from '../helpers/app.js';
import { FakeRedis } from '../helpers/fake-redis.js';
import { config } from '../../src/config/index.js';
import { encrypt } from '../../src/utils/crypto.js';
import { generateTotpSecret, totpCode } from '../../src/utils/totp.js';
import { invalidateAuthSettingsCache } from '../../src/services/system-settings.js';
import { createMfaChallenge, hashRecoveryCode, generateRecoveryCodes, normalizeRecoveryCode } from '../../src/modules/auth/mfa.js';
import { hasStepUp } from '../../src/modules/auth/step-up.js';

/**
 * v1.4 — MFA zorunluluğu, kurtarma kodları, step-up ve admin MFA sıfırlama.
 */
const auditCreate = vi.fn();
vi.mock('../../src/db.js', () => ({ prisma: { auditLog: { create: (a: unknown) => auditCreate(a) } } }));
vi.mock('../../src/jobs/queue.js', () => ({ queueEmail: vi.fn(), queueSms: vi.fn(), queueWebhookDelivery: vi.fn() }));

const secret = generateTotpSecret();
const passwordHash = await bcrypt.hash('dogru-parola', 4);

const token = (claims: Record<string, unknown>) =>
  jwt.sign({ id: 'staff-1', email: 'a@x.com', role: 'admin', type: 'access', sid: 's1', ...claims }, config.JWT_SECRET, { expiresIn: '15m' });
const bearer = (claims: Record<string, unknown> = {}) => ({ authorization: `Bearer ${token(claims)}` });

function makeStaff(overrides: Record<string, unknown> = {}) {
  return {
    id: 'staff-1', email: 'a@x.com', fullName: 'A', role: 'admin', department: null, avatarUrl: null, locale: 'tr',
    isActive: true, passwordHash, mfaEnabled: true, mfaSecretEnc: encrypt(secret), mfaRecoveryCodes: [] as string[],
    ...overrides,
  };
}

async function makeApp(opts: { requiredRoles?: string[]; staff?: ReturnType<typeof makeStaff>; redis?: FakeRedis } = {}) {
  invalidateAuthSettingsCache();
  const staff = opts.staff ?? makeStaff();
  const redis = opts.redis ?? new FakeRedis();
  const prisma = {
    systemSetting: { findUnique: vi.fn(async () => ({ key: 'auth', value: { mfaRequiredRoles: opts.requiredRoles ?? [] } })) },
    staff: {
      findUnique: vi.fn(async () => staff),
      update: vi.fn(async ({ data }: any) => Object.assign(staff, data)),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (!staff.mfaRecoveryCodes.includes(where.mfaRecoveryCodes.has)) return { count: 0 };
        staff.mfaRecoveryCodes = data.mfaRecoveryCodes.set;
        return { count: 1 };
      }),
    },
  };
  const app = buildTestApp(prisma, redis);
  const { authRoutes } = await import('../../src/modules/auth/auth.routes.js');
  const { staffRoutes } = await import('../../src/modules/staff/staff.routes.js');
  app.register(authRoutes, { prefix: '/auth' });
  app.register(staffRoutes, { prefix: '/staff' });
  await app.ready();
  return { app, prisma, staff, redis };
}

beforeEach(() => auditCreate.mockClear());

describe('MFA zorunluluğu (authenticate)', () => {
  it('zorunlu rolde MFA\'sız oturum korumalı uçta 403 mfa_setup_required alır', async () => {
    const { app } = await makeApp({ requiredRoles: ['admin'] });
    const res = await app.inject({ method: 'POST', url: '/auth/staff/step-up', headers: bearer({ mfa: false }), payload: { code: '123456' } });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('mfa_setup_required');
  });

  it('claim\'siz (v1.4 öncesi) token MFA\'sız sayılır', async () => {
    const { app } = await makeApp({ requiredRoles: ['admin'] });
    const res = await app.inject({ method: 'POST', url: '/auth/staff/step-up', headers: bearer(), payload: { code: '123456' } });
    expect(res.statusCode).toBe(403);
  });

  it('MFA kurulum, oturum ve parola uçları MFA\'sız da erişilebilir', async () => {
    const { app } = await makeApp({ requiredRoles: ['admin'], staff: makeStaff({ mfaEnabled: false, mfaSecretEnc: null }) });
    const setup = await app.inject({ method: 'POST', url: '/auth/staff/mfa/setup', headers: bearer({ mfa: false }) });
    expect(setup.statusCode).toBe(200);
    const status = await app.inject({ method: 'GET', url: '/auth/staff/mfa/status', headers: bearer({ mfa: false }) });
    expect(status.json().data).toEqual({ enabled: false, recoveryCodesRemaining: 0, required: true });
    const sessions = await app.inject({ method: 'GET', url: '/auth/staff/sessions', headers: bearer({ mfa: false }) });
    expect(sessions.statusCode).toBe(200);
  });

  it('zorunluluk yalnızca seçilen rollere uygulanır', async () => {
    const { app } = await makeApp({ requiredRoles: ['it_manager'] });
    const res = await app.inject({ method: 'POST', url: '/auth/staff/mfa/recovery-codes', headers: bearer({ mfa: false }), payload: { password: 'x', code: '000000' } });
    expect(res.statusCode).toBe(400); // kimlik doğrulamayı geçti, gövde reddedildi
  });

  it('MFA\'yı karşılayan oturum (mfa: true) engellenmez', async () => {
    const { app } = await makeApp({ requiredRoles: ['admin'] });
    const res = await app.inject({ method: 'POST', url: '/auth/staff/step-up', headers: bearer({ mfa: true }), payload: { code: totpCode(secret) } });
    expect(res.statusCode).toBe(200);
  });

  it('zorunlu rolde MFA kapatılamaz', async () => {
    const { app, staff } = await makeApp({ requiredRoles: ['admin'] });
    const res = await app.inject({ method: 'POST', url: '/auth/staff/mfa/disable', headers: bearer({ mfa: true }), payload: { password: 'dogru-parola', code: totpCode(secret) } });
    expect(res.statusCode).toBe(403);
    expect(staff.mfaEnabled).toBe(true);
  });
});

describe('kurtarma kodları', () => {
  it('kodlar benzersiz, XXXXX-XXXXX biçiminde ve tiresiz/küçük harf yazıma dayanıklı', () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
    expect(hashRecoveryCode(codes[0].toLowerCase().replace('-', ' '))).toBe(hashRecoveryCode(codes[0]));
    expect(normalizeRecoveryCode('abcde-fghjk')).toBe('ABCDEFGHJK');
  });

  it('MFA etkinleştirme kodları bir kez döner; DB\'de yalnızca özetleri durur', async () => {
    const redis = new FakeRedis();
    const staff = makeStaff({ mfaEnabled: false, mfaSecretEnc: null });
    const { app } = await makeApp({ staff, redis });
    const setup = await app.inject({ method: 'POST', url: '/auth/staff/mfa/setup', headers: bearer({ mfa: false }) });
    const res = await app.inject({
      method: 'POST', url: '/auth/staff/mfa/enable', headers: bearer({ mfa: false }),
      payload: { code: totpCode(setup.json().data.secret), password: 'dogru-parola' },
    });
    expect(res.statusCode).toBe(200);
    const codes: string[] = res.json().data.recoveryCodes;
    expect(codes).toHaveLength(10);
    expect(staff.mfaRecoveryCodes).toEqual(codes.map(hashRecoveryCode));
    expect(JSON.stringify(staff.mfaRecoveryCodes)).not.toContain(codes[0]);
    // Eldeki (mfa: false) access token geçersizleşti — istemci yenileyip mfa: true alır.
    expect(await redis.get('staff:invalidated:staff-1')).not.toBeNull();
  });

  it('girişte TOTP yerine geçer, tek kullanımlıktır ve denetlenir', async () => {
    const [code, other] = generateRecoveryCodes(2);
    const redis = new FakeRedis();
    const { app, staff } = await makeApp({ redis, staff: makeStaff({ mfaRecoveryCodes: [hashRecoveryCode(code), hashRecoveryCode(other)] }) });
    const verify = async (value: string) => app.inject({
      method: 'POST', url: '/auth/staff/mfa/verify-login',
      payload: { challenge: await createMfaChallenge(redis as any, 'staff-1'), code: value },
    });
    const ok = await verify(code.toLowerCase());
    expect(ok.statusCode, ok.body).toBe(200);
    expect(staff.mfaRecoveryCodes).toEqual([hashRecoveryCode(other)]);
    expect(auditCreate.mock.calls.map((c) => c[0].data.action)).toContain('mfa_recovery_code_used');
    expect((await verify(code)).statusCode).toBe(401);
  });

  it('geçersiz kurtarma kodu TOTP ile aynı hata sayacına yazılır', async () => {
    const redis = new FakeRedis();
    const { app } = await makeApp({ redis });
    const res = await app.inject({
      method: 'POST', url: '/auth/staff/mfa/verify-login',
      payload: { challenge: await createMfaChallenge(redis as any, 'staff-1'), code: 'AAAAA-BBBBB' },
    });
    expect(res.statusCode).toBe(401);
    expect(await redis.get('mfa:fail:staff-1')).toBe('1');
  });
});

describe('POST /auth/staff/step-up', () => {
  it('MFA\'lı hesapta parola KABUL EDİLMEZ, TOTP gerekir', async () => {
    const { app, redis } = await makeApp();
    const withPassword = await app.inject({ method: 'POST', url: '/auth/staff/step-up', headers: bearer({ mfa: true }), payload: { password: 'dogru-parola' } });
    expect(withPassword.statusCode).toBe(400);
    expect(await hasStepUp(redis as any, 'staff-1', 's1')).toBe(false);
    const withCode = await app.inject({ method: 'POST', url: '/auth/staff/step-up', headers: bearer({ mfa: true }), payload: { code: totpCode(secret) } });
    expect(withCode.statusCode).toBe(200);
    expect(await hasStepUp(redis as any, 'staff-1', 's1')).toBe(true);
  });

  it('MFA\'sız hesap parolayla doğrulanır', async () => {
    const { app, redis } = await makeApp({ staff: makeStaff({ mfaEnabled: false, mfaSecretEnc: null }) });
    const res = await app.inject({ method: 'POST', url: '/auth/staff/step-up', headers: bearer({ mfa: false }), payload: { password: 'dogru-parola' } });
    expect(res.statusCode).toBe(200);
    expect(await hasStepUp(redis as any, 'staff-1', 's1')).toBe(true);
  });

  it('5 hatalı denemeden sonra kilitlenir ve her hata denetlenir', async () => {
    const { app } = await makeApp({ staff: makeStaff({ mfaEnabled: false, mfaSecretEnc: null }) });
    const attempt = (password: string) => app.inject({ method: 'POST', url: '/auth/staff/step-up', headers: bearer({ mfa: false }), payload: { password } });
    for (let i = 0; i < 5; i++) expect((await attempt('yanlis')).statusCode).toBe(400);
    expect((await attempt('dogru-parola')).statusCode).toBe(429);
    expect(auditCreate.mock.calls.filter((c) => c[0].data.action === 'step_up_failed')).toHaveLength(5);
  });
});

describe('POST /staff/:id/mfa/reset', () => {
  const redisWithScan = () => Object.assign(new FakeRedis(), {
    scanStream: () => (async function* () { yield [] as string[]; })(),
  });

  it('admin başka personelin MFA\'sını sıfırlar; kodlar silinir, oturumlar düşer, denetlenir', async () => {
    const staff = makeStaff({ id: 'staff-2', mfaRecoveryCodes: ['h1'] });
    const redis = redisWithScan();
    const { app } = await makeApp({ staff, redis });
    const res = await app.inject({ method: 'POST', url: '/staff/staff-2/mfa/reset', headers: bearer({ mfa: true }) });
    expect(res.statusCode, res.body).toBe(200);
    expect(staff).toMatchObject({ mfaEnabled: false, mfaSecretEnc: null, mfaRecoveryCodes: [] });
    expect(await redis.get('staff:invalidated:staff-2')).not.toBeNull();
    expect(auditCreate.mock.calls.map((c) => c[0].data.action)).toContain('mfa_reset_by_admin');
  });

  it('admin kendi MFA\'sını buradan sıfırlayamaz', async () => {
    const { app, staff } = await makeApp({ redis: redisWithScan() });
    const res = await app.inject({ method: 'POST', url: '/staff/staff-1/mfa/reset', headers: bearer({ mfa: true }) });
    expect(res.statusCode).toBe(400);
    expect(staff.mfaEnabled).toBe(true);
  });

  it('admin olmayan sıfırlayamaz', async () => {
    const { app } = await makeApp({ redis: redisWithScan() });
    const res = await app.inject({ method: 'POST', url: '/staff/staff-2/mfa/reset', headers: bearer({ mfa: true, role: 'it_manager' }) });
    expect(res.statusCode).toBe(403);
  });
});
