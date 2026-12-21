import type Redis from 'ioredis';

/**
 * Admin onaylı, tek seferlik SSO hesap bağlama.
 *
 * Admin/MFA'lı hesaplar ve e-postası doğrulanmamış sağlayıcılar (LDAP, bazı
 * OIDC kurulumları) e-posta eşleşmesiyle OTOMATİK bağlanmaz. Admin personel
 * yönetiminden onay açar; hesabın sahibi süre içinde SSO ile ilk kez girdiğinde
 * bağlanır ve onay tüketilir.
 */
export const LINK_APPROVAL_TTL_SECONDS = 24 * 60 * 60;
const key = (staffId: string) => `sso:link-approved:${staffId}`;

export async function approveSsoLink(redis: Redis, staffId: string): Promise<void> {
  await redis.set(key(staffId), '1', 'EX', LINK_APPROVAL_TTL_SECONDS);
}

/** Onay varsa siler ve true döner (atomik: aynı onay iki kez kullanılamaz). */
export async function consumeSsoLinkApproval(redis: Redis, staffId: string): Promise<boolean> {
  return (await redis.del(key(staffId))) === 1;
}
