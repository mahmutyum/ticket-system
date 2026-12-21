import type Redis from 'ioredis';

/**
 * Hassas işlemler için yeniden doğrulama ("step-up") — v1.4.
 *
 * Kasa `reveal` eskiden yalnızca geçerli bir access token istiyordu: XSS, açık
 * bırakılmış bir oturum ya da çalınmış 15 dakikalık bir token, kasanın TAMAMINI
 * dökmeye yetiyordu. Artık çağıranın son STEP_UP_TTL_SECONDS içinde kimliğini
 * yeniden kanıtlamış olması gerekir (MFA'sı varsa TOTP, yoksa parola).
 *
 * Kanıt OTURUMA bağlıdır (`sid`): bir cihazda yapılan doğrulama, aynı hesabın başka
 * bir cihazdaki (belki çalınmış) oturumuna yetki vermez. Yeni giriş de kanıt sayılır —
 * kullanıcı az önce parola (+MFA) ile ya da IdP üzerinden doğrulanmıştır.
 */
export const STEP_UP_TTL_SECONDS = 5 * 60;
export const MAX_STEP_UP_FAILURES = 5;
export const STEP_UP_LOCK_SECONDS = 15 * 60;

/** Kişi başına kasa görüntüleme tavanı — toplu döküme karşı. */
export const REVEAL_LIMIT = 30;
export const REVEAL_WINDOW_SECONDS = 10 * 60;

const stepUpKey = (staffId: string, sid: string) => `stepup:${staffId}:${sid}`;
const failKey = (staffId: string) => `stepup:fail:${staffId}`;
const revealKey = (staffId: string) => `vault:reveal:${staffId}`;

export async function grantStepUp(redis: Redis, staffId: string, sid: string): Promise<void> {
  await redis.set(stepUpKey(staffId, sid), '1', 'EX', STEP_UP_TTL_SECONDS);
}

export async function hasStepUp(redis: Redis, staffId: string, sid: string): Promise<boolean> {
  return (await redis.get(stepUpKey(staffId, sid))) !== null;
}

export async function isStepUpLocked(redis: Redis, staffId: string): Promise<boolean> {
  return Number((await redis.get(failKey(staffId))) ?? 0) >= MAX_STEP_UP_FAILURES;
}

export async function recordStepUpFailure(redis: Redis, staffId: string): Promise<number> {
  const failures = await redis.incr(failKey(staffId));
  if (failures === 1) await redis.expire(failKey(staffId), STEP_UP_LOCK_SECONDS);
  return failures;
}

export async function clearStepUpFailures(redis: Redis, staffId: string): Promise<void> {
  await redis.del(failKey(staffId));
}

/** Görüntülemeyi sayar; pencere içindeki toplamı döner (REVEAL_LIMIT aşılırsa reddedilir). */
export async function countReveal(redis: Redis, staffId: string): Promise<number> {
  const count = await redis.incr(revealKey(staffId));
  if (count === 1) await redis.expire(revealKey(staffId), REVEAL_WINDOW_SECONDS);
  return count;
}
