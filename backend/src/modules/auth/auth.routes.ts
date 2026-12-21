import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import bcrypt from 'bcrypt';
import type Redis from 'ioredis';
import { staffLoginSchema, refreshTokenSchema, changePasswordSchema, mfaVerifySchema, mfaEnableSchema, disableMfaSchema, loginResponseSchema, refreshResponseSchema, sessionsResponseSchema, revokedSessionsResponseSchema, mfaSetupResponseSchema, updateLocaleSchema, stepUpSchema, stepUpResponseSchema, recoveryCodesResponseSchema, mfaStatusResponseSchema } from './auth.schema.js';
import { commonErrorResponses, errorResponseSchema, successResponseSchema } from '../../utils/api-schema.js';
import {
  generateTokens,
  verifyRefreshToken,
  refreshKey,
  invalidateAccessTokens,
} from '../../plugins/auth.js';
import { config } from '../../config/index.js';
import { createAuditLog } from '../../middleware/audit.js';
import { decrypt, encrypt } from '../../utils/crypto.js';
import { generateTotpSecret, totpUri, verifyTotp } from '../../utils/totp.js';
import { t } from '../../i18n/index.js';
import { issueSession, mfaSetupRequired, REFRESH_GRACE_SECONDS, refreshPrevKey, refreshTtlFor } from './session.js';
import { getAuthSettings, isMfaRequiredForRole } from '../../services/system-settings.js';
import {
  clearStepUpFailures, grantStepUp, isStepUpLocked, recordStepUpFailure, STEP_UP_TTL_SECONDS,
} from './step-up.js';
import {
  clearMfaFailures,
  consumeMfaChallenge,
  consumeRecoveryCode,
  generateRecoveryCodes,
  hashRecoveryCode,
  isTotpCode,
  createMfaChallenge,
  isMfaLocked,
  readMfaChallenge,
  recordMfaFailure,
  verifyAndConsumeTotp,
} from './mfa.js';


/**
 * Hesap kilitleme — iki katman.
 *
 * Rate limit IP başınadır ve dağıtık bir denemeyi durdurmaz; yalnızca hesap başına
 * kilit ise tersine bir DoS aracıdır: e-postayı bilen HERKES 5 yanlış parolayla
 * yöneticiyi 15 dakikalığına dışarıda bırakabiliyordu (sürekli tekrarla kalıcı).
 *  - (e-posta, IP) başına 5 hata → yalnızca o IP kilitlenir; meşru kullanıcı kendi
 *    ağından girmeye devam eder.
 *  - e-posta başına (tüm IP'ler) 50 hata → hesap kilitlenir: dağıtık kaba kuvvete
 *    karşı üst sınır. Bunu tetiklemek için çok sayıda IP gerekir.
 */
const MAX_FAILED_LOGINS_PER_IP = 5;
const MAX_FAILED_LOGINS_PER_ACCOUNT = 50;
const LOCKOUT_SECONDS = 15 * 60;
const failKey = (email: string) => `login:fail:${email}`;
const failIpKey = (email: string, ip: string) => `login:fail-ip:${email}:${ip}`;
const mfaSetupKey = (staffId: string) => `mfa:setup:${staffId}`;

async function sessionKeys(redis: Redis, staffId: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, found] = await redis.scan(cursor, 'MATCH', `refresh:${staffId}:*`, 'COUNT', 100);
    cursor = next;
    keys.push(...found);
  } while (cursor !== '0');
  return keys;
}

/**
 * Kullanıcı sayımı (enumeration) için sabit maliyetli sahte hash.
 *
 * `bcrypt.compare` yalnızca kullanıcı VARSA çalıştırılırsa, olmayan bir e-posta
 * ~1 DB turunda, var olan bir e-posta ~250 ms'de (bcrypt cost 12) yanıt döner —
 * ölçülebilir bir sayım oracle'ı. Kullanıcı bulunamadığında da aynı işi yapmak
 * bu farkı kapatır. Değer önemsiz; yalnızca geçerli bir bcrypt hash olması yeter.
 */
const DUMMY_HASH = '$2b$12$C6UzMDM.H6dfI/f/IKcEe.7iHW7hVQZ2Nl3xkZL8XxJvGqZ0hqZ0G';

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  // Staff login
  app.post('/staff/login', {
    schema: {
      body: staffLoginSchema,
      response: { 200: loginResponseSchema, ...commonErrorResponses },
      tags: ['Auth'],
      summary: 'Personel oturumu açar',
    },
    config: {
      rateLimit: { max: 5, timeWindow: '1 minute' },
    },
  }, async (request, reply) => {
    const body = request.body;
    const ip = (request.headers['x-real-ip'] as string) || request.ip;

    // Hesap ya da bu IP için kilit var mı?
    const [accountFails, ipFails] = await Promise.all([
      app.redis.get(failKey(body.email)),
      app.redis.get(failIpKey(body.email, ip)),
    ]);
    if (Number(accountFails ?? 0) >= MAX_FAILED_LOGINS_PER_ACCOUNT || Number(ipFails ?? 0) >= MAX_FAILED_LOGINS_PER_IP) {
      return reply.status(429).send({
        success: false,
        error: t(request, 'auth.account_locked'),
      });
    }

    const staff = await app.prisma.staff.findUnique({
      where: { email: body.email },
    });

    // Kullanıcı yoksa da bcrypt çalıştır — yanıt süresi ayırt edici olmasın.
    const hash = staff?.passwordHash ?? DUMMY_HASH;
    const validPassword = await bcrypt.compare(body.password, hash);

    if (!staff || !staff.isActive || !validPassword) {
      const count = await app.redis.incr(failKey(body.email));
      if (count === 1) await app.redis.expire(failKey(body.email), LOCKOUT_SECONDS);
      const ipCount = await app.redis.incr(failIpKey(body.email, ip));
      if (ipCount === 1) await app.redis.expire(failIpKey(body.email, ip), LOCKOUT_SECONDS);

      // Başarısız giriş DENETİM KAYDINA yazılır — önceden hiçbir iz kalmıyordu,
      // yani bir brute force denemesi tamamen sessizdi.
      await createAuditLog({
        entityType: 'auth',
        entityId: body.email,
        action: 'login_failed',
        changes: {
          attempt: count,
          reason: !staff ? 'unknown_email' : !staff.isActive ? 'inactive' : 'bad_password',
        },
        performedBy: body.email,
        ipAddress: ip,
      });

      return reply.status(401).send({ success: false, error: t(request, 'auth.invalid_credentials') });
    }

    // Başarılı giriş yalnızca bu IP'nin sayacını sıfırlar. Hesap geneli sayaç kendi
    // süresiyle (15 dk) düşer: sıfırlansaydı kurbanın her girişi dağıtık bir
    // denemenin birikimini silerdi.
    await app.redis.del(failIpKey(body.email, ip));

    // SSO zorunluysa yerel parola yalnızca admin'lere (acil durum / break-glass) açıktır.
    // Kontrol parola doğrulandıktan SONRA yapılır: aksi hâlde hangi e-postanın hangi
    // rolde olduğu parolasız öğrenilebilirdi.
    if (staff.role !== 'admin' && (await getAuthSettings(app.prisma)).localLoginDisabled) {
      await createAuditLog({
        entityType: 'auth', entityId: staff.id, action: 'login_blocked_local_disabled',
        performedBy: staff.email, ipAddress: ip,
      });
      return reply.status(403).send({ success: false, error: t(request, 'auth.local_login_disabled') });
    }

    if (staff.mfaEnabled && staff.mfaSecretEnc) {
      if (await isMfaLocked(app.redis, staff.id)) {
        return reply.status(429).send({ success: false, error: t(request, 'auth.account_locked') });
      }
      const challenge = await createMfaChallenge(app.redis, staff.id);
      return reply.send({ success: true, data: { mfaRequired: true, challenge } });
    }

    reply.send({ success: true, data: await issueSession(app, reply, staff) });
  });

  app.post('/staff/mfa/verify-login', {
    schema: {
      body: mfaVerifySchema,
      response: { 200: loginResponseSchema, ...commonErrorResponses },
      tags: ['Auth'],
      summary: 'MFA giriş doğrulamasını tamamlar',
    },
    config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
  }, async (request, reply) => {
    const body = request.body;
    const ip = (request.headers['x-real-ip'] as string) || request.ip;
    const staffId = await readMfaChallenge(app.redis, body.challenge);
    if (!staffId) return reply.status(401).send({ success: false, error: t(request, 'auth.mfa_challenge_invalid') });
    if (await isMfaLocked(app.redis, staffId)) {
      await consumeMfaChallenge(app.redis, body.challenge);
      return reply.status(429).send({ success: false, error: t(request, 'auth.account_locked') });
    }
    const staff = await app.prisma.staff.findUnique({ where: { id: staffId } });
    // 6 haneli kod TOTP'dir; diğer her şey tek kullanımlık kurtarma kodu olarak denenir.
    // İkisi de aynı hata sayaçlarına yazılır — kurtarma kodu kaba kuvvet için arka kapı değildir.
    let valid = false;
    let recoveryRemaining: number | null = null;
    if (staff?.isActive && staff.mfaEnabled && staff.mfaSecretEnc) {
      if (isTotpCode(body.code)) {
        valid = await verifyAndConsumeTotp(app.redis, staff.id, staff.mfaSecretEnc, body.code);
      } else {
        recoveryRemaining = await consumeRecoveryCode(app.prisma, staff, body.code);
        valid = recoveryRemaining !== null;
      }
    }
    if (!staff || !valid) {
      const { locked, accountFailures } = await recordMfaFailure(app.redis, body.challenge, staffId);
      await createAuditLog({
        entityType: 'auth',
        entityId: staffId,
        action: 'mfa_failed',
        changes: { attempt: accountFailures, locked },
        performedBy: staff?.email ?? staffId,
        ipAddress: ip,
      });
      return reply.status(locked ? 429 : 401).send({
        success: false,
        error: t(request, locked ? 'auth.account_locked' : 'auth.mfa_code_invalid'),
      });
    }
    await consumeMfaChallenge(app.redis, body.challenge);
    await clearMfaFailures(app.redis, staff.id);
    if (recoveryRemaining !== null) {
      await createAuditLog({
        entityType: 'auth', entityId: staff.id, action: 'mfa_recovery_code_used',
        changes: { remaining: recoveryRemaining }, performedBy: staff.email, ipAddress: ip,
      });
    }
    reply.send({ success: true, data: await issueSession(app, reply, staff) });
  });

  // Refresh token
  app.post('/staff/refresh', {
    schema: {
      body: refreshTokenSchema.optional(),
      response: { 200: refreshResponseSchema, ...commonErrorResponses },
      tags: ['Auth'],
      summary: 'Erişim tokenını yeniler',
    },
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const token = request.cookies?.refresh_token ||
      request.body?.refreshToken;

    if (!token) {
      return reply.status(401).send({ success: false, error: t(request, 'auth.refresh_token_required') });
    }

    try {
      // verifyRefreshToken artık `type: 'refresh'` claim'ini de zorlar — bir
      // access token buraya getirilirse reddedilir (ve tersi).
      const payload = verifyRefreshToken(token);

      const sessionKey = refreshKey(payload.id, payload.sid);
      const sessionStart = typeof payload.sst === 'number' ? payload.sst : (payload.iat ?? 0);
      const ttl = refreshTtlFor(sessionStart);
      if (ttl === 0) {
        // Mutlak ömür doldu — yeniden giriş zorunlu.
        await app.redis.del(sessionKey, refreshPrevKey(payload.id, payload.sid));
        return reply.status(401).send({ success: false, error: t(request, 'auth.refresh_token_invalid') });
      }

      // Bu OTURUMUN saklı token'ı ile eşleşmeli.
      const storedToken = await app.redis.get(sessionKey);
      let graceReplay = false;
      if (storedToken !== token) {
        const previous = storedToken ? await app.redis.get(refreshPrevKey(payload.id, payload.sid)) : null;
        if (storedToken && previous === token) {
          // Az önce döndürülmüş token (başka sekmenin eşzamanlı yenilemesi):
          // yeniden döndürmeden güncel token'la devam edilir.
          graceReplay = true;
        } else {
          if (storedToken) {
            // Döndürülmüş (eski) bir refresh token yeniden kullanıldı: token
            // çalınmış ve saldırgan ya da kurban ondan önce yenilemiş. Hangisinin
            // meşru olduğu bilinemez — oturum TAMAMEN kapatılır.
            await app.redis.del(sessionKey, refreshPrevKey(payload.id, payload.sid));
            await createAuditLog({
              entityType: 'auth', entityId: payload.id, action: 'refresh_token_reuse',
              changes: { sid: payload.sid }, performedBy: payload.email,
              ipAddress: (request.headers['x-real-ip'] as string) || request.ip,
            });
          }
          return reply.status(401).send({ success: false, error: t(request, 'auth.refresh_token_invalid') });
        }
      }

      const staff = await app.prisma.staff.findUnique({
        where: { id: payload.id },
      });

      if (!staff || !staff.isActive) {
        return reply.status(401).send({ success: false, error: t(request, 'auth.account_inactive') });
      }

      // Rol DB'den YENİDEN okunur. Rol değiştiğinde access token'lar
      // geçersizleştirilir; istemci buraya düşer ve GÜNCEL rolüyle devam eder.
      // `mfa` de yeniden hesaplanır: kullanıcı MFA'yı az önce kurduysa / kapattıysa
      // yeni access token bunu yansıtır. IdP oturumu (sso) ikinci faktörü devretmiştir.
      const mfa = staff.mfaEnabled || payload.sso === true;
      const tokens = generateTokens(
        { id: staff.id, email: staff.email, role: staff.role, mfa, sso: payload.sso === true },
        payload.sid,
        sessionStart,
      );

      if (graceReplay) {
        tokens.refreshToken = storedToken!;
      } else {
        // Rotasyon: eski refresh token yalnızca kısa bir yarış penceresi boyunca
        // tanınır; sonrasında kullanımı yeniden kullanım (çalınma) sayılır.
        await app.redis.multi()
          .set(sessionKey, tokens.refreshToken, 'EX', ttl)
          .set(refreshPrevKey(staff.id, payload.sid), token, 'EX', REFRESH_GRACE_SECONDS)
          .exec();
      }

      reply
        .setCookie('refresh_token', tokens.refreshToken, {
          httpOnly: true,
          secure: config.NODE_ENV === 'production',
          sameSite: 'lax',
          path: '/',
          maxAge: ttl,
        })
        .send({
          success: true,
          data: {
            accessToken: tokens.accessToken,
            // Yenileme sonrası MFA durumu tazelensin (ör. kullanıcı MFA kurdu).
            user: {
              id: staff.id,
              email: staff.email,
              fullName: staff.fullName,
              role: staff.role,
              department: staff.department,
              avatarUrl: staff.avatarUrl,
              mfaEnabled: staff.mfaEnabled,
              locale: staff.locale,
            },
            mfaWarningEnabled: config.MFA_WARNING_ENABLED,
            mfaSetupRequired: await mfaSetupRequired(app, staff.role, mfa),
          },
        });
    } catch {
      return reply.status(401).send({ success: false, error: t(request, 'auth.refresh_token_invalid') });
    }
  });

  // Personel bildirim dili tercihi. Frontend, UI dili değiştiğinde bunu senkronlar;
  // böylece e-posta/SMS bildirimleri personelin panelde kullandığı dilde gider.
  app.patch('/staff/preferences', {
    preValidation: [app.authenticate],
    config: { allowWithoutMfa: true },
    schema: {
      body: updateLocaleSchema,
      tags: ['Auth'],
      summary: 'Personel bildirim dilini günceller',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    await app.prisma.staff.update({
      where: { id: request.staffUser!.id },
      data: { locale: request.body.locale },
    });
    reply.send({ success: true });
  });

  // Staff logout — YALNIZCA bu oturumu kapatır, diğer cihazlar etkilenmez.
  app.post('/staff/logout', {
    preValidation: [app.authenticate],
    config: { allowWithoutMfa: true },
    schema: {
      tags: ['Auth'],
      summary: 'Geçerli personel oturumunu kapatır',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id, sid } = request.staffUser!;
    await app.redis.del(refreshKey(id, sid));
    reply
      .clearCookie('refresh_token', { path: '/' })
      .send({ success: true });
  });

  app.get('/staff/sessions', {
    preValidation: [app.authenticate],
    config: { allowWithoutMfa: true },
    schema: {
      tags: ['Auth'],
      summary: 'Aktif personel oturumlarını listeler',
      response: { 200: sessionsResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id, sid } = request.staffUser!;
    const keys = await sessionKeys(app.redis, id);
    const sessions = await Promise.all(keys.map(async (key) => ({
      sid: key.slice(key.lastIndexOf(':') + 1),
      current: key.endsWith(`:${sid}`),
      expiresInSeconds: await app.redis.ttl(key),
    })));
    reply.send({ success: true, data: sessions });
  });

  app.delete('/staff/sessions/others', {
    preValidation: [app.authenticate],
    config: { allowWithoutMfa: true },
    schema: {
      tags: ['Auth'],
      summary: 'Geçerli oturum dışındaki oturumları kapatır',
      response: { 200: revokedSessionsResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id, sid } = request.staffUser!;
    const keys = (await sessionKeys(app.redis, id)).filter((key) => !key.endsWith(`:${sid}`));
    if (keys.length > 0) await app.redis.del(...keys);
    await createAuditLog({
      entityType: 'auth', entityId: id, action: 'sessions_revoked',
      changes: { count: keys.length }, performedBy: request.staffUser!.email,
      ipAddress: (request.headers['x-real-ip'] as string) || request.ip,
    });
    reply.send({ success: true, data: { revoked: keys.length } });
  });

  app.post('/staff/change-password', {
    preValidation: [app.authenticate],
    config: { allowWithoutMfa: true },
    schema: {
      body: changePasswordSchema,
      tags: ['Auth'],
      summary: 'Personel parolasını değiştirir',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const body = request.body;
    const staff = await app.prisma.staff.findUnique({ where: { id: request.staffUser!.id } });
    if (!staff || !(await bcrypt.compare(body.currentPassword, staff.passwordHash))) {
      return reply.status(400).send({ success: false, error: t(request, 'auth.current_password_wrong') });
    }
    const passwordHash = await bcrypt.hash(body.newPassword, 12);
    await app.prisma.staff.update({ where: { id: staff.id }, data: { passwordHash } });
    const keys = await sessionKeys(app.redis, staff.id);
    if (keys.length > 0) await app.redis.del(...keys);
    await invalidateAccessTokens(app.redis, staff.id);
    await createAuditLog({
      entityType: 'auth', entityId: staff.id, action: 'password_changed',
      performedBy: staff.email,
      ipAddress: (request.headers['x-real-ip'] as string) || request.ip,
    });
    reply.clearCookie('refresh_token', { path: '/' }).send({ success: true });
  });

  app.post('/staff/mfa/setup', {
    preValidation: [app.authenticate],
    config: { allowWithoutMfa: true },
    schema: {
      tags: ['Auth'],
      summary: 'MFA kurulum sırrı oluşturur',
      response: { 200: mfaSetupResponseSchema, 409: errorResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const staff = await app.prisma.staff.findUnique({ where: { id: request.staffUser!.id } });
    if (!staff) return reply.status(404).send({ success: false, error: t(request, 'auth.staff_not_found') });
    // Etkin MFA yeni sırla EZİLEMEZ: önce (parola + kod ile) kapatılmalı.
    if (staff.mfaEnabled) return reply.status(409).send({ success: false, error: t(request, 'auth.mfa_already_enabled') });
    const secret = generateTotpSecret();
    await app.redis.set(mfaSetupKey(staff.id), encrypt(secret), 'EX', 10 * 60);
    reply.send({ success: true, data: { secret, uri: totpUri(secret, staff.email, config.APP_NAME) } });
  });

  /**
   * MFA etkinleştirme.
   *
   * Eskiden yalnızca geçerli bir access token + kurulum kodu yetiyordu ve etkin MFA'nın
   * üzerine yazılabiliyordu: XSS ya da açık bırakılmış bir oturumla access token'ı ele
   * geçiren, KENDİ sırrını bağlayıp hesabı kalıcı olarak ele geçirebilir, gerçek sahibi
   * dışarıda bırakabilirdi. Artık parola istenir, etkin MFA ezilmez ve etkinleştirme
   * anında diğer tüm oturumlar kapatılır (MFA'sız açılmış oturumlar yaşamasın).
   */
  app.post('/staff/mfa/enable', {
    preValidation: [app.authenticate],
    config: { allowWithoutMfa: true },
    schema: {
      body: mfaEnableSchema,
      tags: ['Auth'],
      summary: 'MFA korumasını etkinleştirir ve kurtarma kodlarını döner',
      response: { 200: recoveryCodesResponseSchema, 409: errorResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { code, password } = request.body;
    const { id, sid } = request.staffUser!;
    const staff = await app.prisma.staff.findUnique({ where: { id } });
    if (!staff || !(await bcrypt.compare(password, staff.passwordHash))) {
      return reply.status(400).send({ success: false, error: t(request, 'auth.password_or_mfa_invalid') });
    }
    if (staff.mfaEnabled) return reply.status(409).send({ success: false, error: t(request, 'auth.mfa_already_enabled') });
    const pending = await app.redis.get(mfaSetupKey(id));
    if (!pending || !verifyTotp(decrypt(pending), code)) {
      return reply.status(400).send({ success: false, error: t(request, 'auth.mfa_code_or_setup_invalid') });
    }
    // Kurtarma kodları YALNIZCA bu yanıtta görünür; DB'de özetleri durur.
    const recoveryCodes = generateRecoveryCodes();
    await app.prisma.staff.update({
      where: { id },
      data: { mfaSecretEnc: pending, mfaEnabled: true, mfaRecoveryCodes: recoveryCodes.map(hashRecoveryCode) },
    });
    await app.redis.del(mfaSetupKey(id));
    // Eldeki access token `mfa: false` taşır; geçersizleştirilince istemci yeniler ve
    // MFA'yı karşılayan bir token alır (zorunlu rolde kilit böyle açılır).
    await invalidateAccessTokens(app.redis, id);
    const others = (await sessionKeys(app.redis, id)).filter((key) => !key.endsWith(`:${sid}`));
    if (others.length > 0) await app.redis.del(...others);
    await createAuditLog({
      entityType: 'auth', entityId: id, action: 'mfa_enabled', changes: { sessionsRevoked: others.length },
      performedBy: request.staffUser!.email, ipAddress: (request.headers['x-real-ip'] as string) || request.ip,
    });
    reply.send({ success: true, data: { recoveryCodes } });
  });

  app.get('/staff/mfa/status', {
    preValidation: [app.authenticate],
    config: { allowWithoutMfa: true },
    schema: {
      tags: ['Auth'],
      summary: 'MFA durumu ve kalan kurtarma kodu sayısı',
      response: { 200: mfaStatusResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const staff = await app.prisma.staff.findUnique({
      where: { id: request.staffUser!.id },
      select: { mfaEnabled: true, mfaRecoveryCodes: true, role: true },
    });
    if (!staff) return reply.status(404).send({ success: false, error: t(request, 'auth.staff_not_found') });
    reply.send({
      success: true,
      data: {
        enabled: staff.mfaEnabled,
        recoveryCodesRemaining: staff.mfaRecoveryCodes.length,
        required: await isMfaRequiredForRole(app.prisma, staff.role),
      },
    });
  });

  // Kurtarma kodlarını yeniler — eskilerin TAMAMI geçersiz olur. Parola + TOTP ister:
  // kodlar ikinci faktörün yerine geçer, bu yüzden üretimi de iki faktörle korunur.
  app.post('/staff/mfa/recovery-codes', {
    preValidation: [app.authenticate],
    config: { rateLimit: { max: 5, timeWindow: '10 minutes' } },
    schema: {
      body: disableMfaSchema,
      tags: ['Auth'],
      summary: 'MFA kurtarma kodlarını yeniden üretir',
      response: { 200: recoveryCodesResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const body = request.body;
    const staff = await app.prisma.staff.findUnique({ where: { id: request.staffUser!.id } });
    if (!staff?.mfaEnabled || !staff.mfaSecretEnc || !(await bcrypt.compare(body.password, staff.passwordHash)) || !verifyTotp(decrypt(staff.mfaSecretEnc), body.code)) {
      return reply.status(400).send({ success: false, error: t(request, 'auth.password_or_mfa_invalid') });
    }
    const recoveryCodes = generateRecoveryCodes();
    await app.prisma.staff.update({ where: { id: staff.id }, data: { mfaRecoveryCodes: recoveryCodes.map(hashRecoveryCode) } });
    await createAuditLog({
      entityType: 'auth', entityId: staff.id, action: 'mfa_recovery_codes_regenerated',
      performedBy: staff.email, ipAddress: (request.headers['x-real-ip'] as string) || request.ip,
    });
    reply.send({ success: true, data: { recoveryCodes } });
  });

  /**
   * Step-up: hassas işlem (kasa görüntüleme) öncesi yeniden doğrulama.
   *
   * MFA'lı hesap TOTP ile, MFA'sız hesap parolayla doğrulanır. MFA'lı hesapta parola
   * KABUL EDİLMEZ: parola, token'ı çalan birinin de (keylogger, phishing) elinde
   * olabilecek faktördür. Yalnızca IdP ile giren ve yerel MFA'sı olmayan hesabın
   * kullanılabilir parolası yoktur; o hesap yeniden giriş yaparak kanıt üretir.
   */
  app.post('/staff/step-up', {
    preValidation: [app.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
    schema: {
      body: stepUpSchema,
      tags: ['Auth'],
      summary: 'Hassas işlemler için kimliği yeniden doğrular',
      response: { 200: stepUpResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id, sid, email } = request.staffUser!;
    const ip = (request.headers['x-real-ip'] as string) || request.ip;
    if (await isStepUpLocked(app.redis, id)) {
      return reply.status(429).send({ success: false, error: t(request, 'auth.account_locked') });
    }
    const staff = await app.prisma.staff.findUnique({ where: { id } });
    let valid = false;
    if (staff?.isActive) {
      if (staff.mfaEnabled && staff.mfaSecretEnc) {
        valid = Boolean(request.body.code) && await verifyAndConsumeTotp(app.redis, id, staff.mfaSecretEnc, request.body.code!);
      } else {
        valid = Boolean(request.body.password) && await bcrypt.compare(request.body.password!, staff.passwordHash);
      }
    }
    if (!valid) {
      const failures = await recordStepUpFailure(app.redis, id);
      await createAuditLog({
        entityType: 'auth', entityId: id, action: 'step_up_failed',
        changes: { attempt: failures }, performedBy: email, ipAddress: ip,
      });
      return reply.status(400).send({ success: false, error: t(request, 'auth.step_up_invalid') });
    }
    await clearStepUpFailures(app.redis, id);
    await grantStepUp(app.redis, id, sid);
    reply.send({ success: true, data: { expiresInSeconds: STEP_UP_TTL_SECONDS } });
  });

  app.post('/staff/mfa/disable', {
    preValidation: [app.authenticate],
    schema: {
      body: disableMfaSchema,
      tags: ['Auth'],
      summary: 'MFA korumasını devre dışı bırakır',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const body = request.body;
    const staff = await app.prisma.staff.findUnique({ where: { id: request.staffUser!.id } });
    if (!staff?.mfaSecretEnc || !(await bcrypt.compare(body.password, staff.passwordHash)) || !verifyTotp(decrypt(staff.mfaSecretEnc), body.code)) {
      return reply.status(400).send({ success: false, error: t(request, 'auth.password_or_mfa_invalid') });
    }
    // Rol için MFA zorunluysa kapatılamaz — kapatılsaydı hesap anında kuruluma kilitlenirdi.
    if (await isMfaRequiredForRole(app.prisma, staff.role)) {
      return reply.status(403).send({ success: false, error: t(request, 'auth.mfa_required_for_role') });
    }
    await app.prisma.staff.update({ where: { id: staff.id }, data: { mfaSecretEnc: null, mfaEnabled: false, mfaRecoveryCodes: [] } });
    // Mevcut access token'lar `mfa: true` taşır; durum değişti, yenilensin.
    await invalidateAccessTokens(app.redis, staff.id);
    await createAuditLog({ entityType: 'auth', entityId: staff.id, action: 'mfa_disabled', performedBy: staff.email, ipAddress: request.ip });
    reply.send({ success: true });
  });

  // POST /auth/lookup KALDIRILDI: hiçbir istemci kullanmıyordu ve kimliği doğrulanmış
  // HER personele, şirket kapsamına bakmadan herhangi bir talep sahibinin adını ve
  // şirketini döndüren bir e-posta sayım/PII uç noktasıydı.
};
