import type Redis from 'ioredis';
import { decrypt } from '../../utils/crypto.js';
import { verifyTotp } from '../../utils/totp.js';
import { nanoid } from 'nanoid';

/**
 * Giriş sırasındaki TOTP doğrulaması (yerel parola ve LDAP girişleri ortak).
 *
 * Eskiden başarısız kod challenge'ı SİLMİYORDU ve hesap başına bir sayaç yoktu:
 * parolayı ele geçiren saldırgan 5 dakikalık challenge ömrü boyunca, IP başına
 * limiti farklı istemcilere yayarak 10⁶'lık kod uzayını sessizce deneyebiliyordu
 * (başarısız MFA denetime de yazılmıyordu). Burada üç katman var:
 *  1. challenge başına en fazla MAX_ATTEMPTS_PER_CHALLENGE hatalı deneme — sonra silinir,
 *  2. hesap başına (challenge'dan bağımsız) MAX_FAILURES_PER_ACCOUNT hata → LOCK_SECONDS kilit,
 *  3. aynı kod pencere içinde ikinci kez kullanılamaz (replay).
 */
export const MFA_CHALLENGE_TTL_SECONDS = 5 * 60;
export const MAX_ATTEMPTS_PER_CHALLENGE = 5;
export const MAX_FAILURES_PER_ACCOUNT = 10;
export const MFA_LOCK_SECONDS = 15 * 60;
/** TOTP ±1 pencere = 90 sn; kullanılan kod bu süre boyunca hatırlanır. */
const USED_CODE_TTL_SECONDS = 120;

const challengeKey = (challenge: string) => `mfa:challenge:${challenge}`;
const attemptsKey = (challenge: string) => `mfa:challenge:attempts:${challenge}`;
const failKey = (staffId: string) => `mfa:fail:${staffId}`;
const usedKey = (staffId: string, code: string) => `mfa:used:${staffId}:${code}`;

export async function isMfaLocked(redis: Redis, staffId: string): Promise<boolean> {
  return Number((await redis.get(failKey(staffId))) ?? 0) >= MAX_FAILURES_PER_ACCOUNT;
}

export async function createMfaChallenge(redis: Redis, staffId: string): Promise<string> {
  const challenge = nanoid(32);
  await redis.set(challengeKey(challenge), staffId, 'EX', MFA_CHALLENGE_TTL_SECONDS);
  return challenge;
}

/** Challenge'ın ait olduğu personel kimliği (yoksa/süresi dolmuşsa null). */
export async function readMfaChallenge(redis: Redis, challenge: string): Promise<string | null> {
  return redis.get(challengeKey(challenge));
}

export async function consumeMfaChallenge(redis: Redis, challenge: string): Promise<void> {
  await redis.del(challengeKey(challenge), attemptsKey(challenge));
}

/**
 * Hatalı denemeyi sayar; challenge veya hesap sınırı dolduysa challenge'ı siler.
 * Dönen değer: hesabın kilitlenip kilitlenmediği.
 */
export async function recordMfaFailure(redis: Redis, challenge: string, staffId: string): Promise<{ locked: boolean; accountFailures: number }> {
  const attempts = await redis.incr(attemptsKey(challenge));
  if (attempts === 1) await redis.expire(attemptsKey(challenge), MFA_CHALLENGE_TTL_SECONDS);
  const accountFailures = await redis.incr(failKey(staffId));
  if (accountFailures === 1) await redis.expire(failKey(staffId), MFA_LOCK_SECONDS);
  const locked = accountFailures >= MAX_FAILURES_PER_ACCOUNT;
  if (locked || attempts >= MAX_ATTEMPTS_PER_CHALLENGE) await consumeMfaChallenge(redis, challenge);
  return { locked, accountFailures };
}

export async function clearMfaFailures(redis: Redis, staffId: string): Promise<void> {
  await redis.del(failKey(staffId));
}

/**
 * Kodu doğrular ve TEK KULLANIMLIK yapar: geçerli bir kod gözlemlenip (omuz
 * üstünden, kayıtlı ekran) pencere içinde tekrar kullanılamaz.
 */
export async function verifyAndConsumeTotp(redis: Redis, staffId: string, secretEnc: string, code: string): Promise<boolean> {
  if (!verifyTotp(decrypt(secretEnc), code)) return false;
  const fresh = await redis.set(usedKey(staffId, code), '1', 'EX', USED_CODE_TTL_SECONDS, 'NX');
  return fresh === 'OK';
}
