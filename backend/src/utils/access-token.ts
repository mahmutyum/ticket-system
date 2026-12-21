import crypto from 'node:crypto';
import { nanoid } from 'nanoid';
import type { PrismaClient } from '../generated/prisma/client.js';
import { decrypt, encrypt } from './crypto.js';

/**
 * Public takip token'ı (bearer sır) — saklama biçimi (v1.4).
 *
 * Eskiden `tickets.access_token` düz metindi: bir veritabanı dökümü, yedek sızıntısı
 * ya da salt-okunur bir SQL erişimi, açık her talebin takip linkini doğrudan veriyordu.
 * Artık iki türev saklanır:
 *  - `accessTokenHash` (SHA-256): gelen token bununla aranır. Token 32 karakterlik
 *    rastgele bir değer olduğu için hızlı özet yeterlidir (parola değil).
 *  - `accessTokenEnc` (AES-256-GCM, CREDENTIALS_ENC_KEY): bildirim e-postalarına link
 *    koyabilmek için ham değer geri elde edilebilmeli; özet tek başına bunu sağlamaz.
 * Sonuç: veritabanını ele geçiren, uygulama anahtarı olmadan link üretemez.
 */
export function hashAccessToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Sunulan token saklanan özetle eşleşiyor mu (sabit zamanlı). */
export function accessTokenMatches(storedHash: string, token: string): boolean {
  const given = Buffer.from(hashAccessToken(token), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  return given.length === stored.length && crypto.timingSafeEqual(given, stored);
}

/** Bir token için saklanacak alan çifti. */
export function sealAccessToken(token: string): { accessTokenHash: string; accessTokenEnc: string } {
  return { accessTokenHash: hashAccessToken(token), accessTokenEnc: encrypt(token) };
}

/** Yeni token üretir; ham değer yalnızca çağırana döner. */
export function newAccessToken(): { token: string; accessTokenHash: string; accessTokenEnc: string } {
  const token = nanoid(32);
  return { token, ...sealAccessToken(token) };
}

/** Saklanan şifreli değerden ham token (link üretimi, SSE yayını). */
export function openAccessToken(ticket: { accessTokenEnc: string }): string {
  return decrypt(ticket.accessTokenEnc);
}

/**
 * v1.4 öncesi satırların geçişi: migration özeti SQL'de doldurur ama şifreli kopya
 * uygulama anahtarını gerektirir. Açılışta (dinlemeye başlamadan ÖNCE) çağrılır;
 * kalan düz metin değerleri şifreler ve eski sütunu boşaltır. İdempotent.
 */
export async function sealLegacyAccessTokens(prisma: Pick<PrismaClient, 'ticket'>): Promise<number> {
  let sealed = 0;
  for (;;) {
    const rows = await prisma.ticket.findMany({
      where: { legacyAccessToken: { not: null } },
      select: { id: true, legacyAccessToken: true },
      take: 500,
    });
    if (rows.length === 0) return sealed;
    for (const row of rows) {
      await prisma.ticket.update({
        where: { id: row.id },
        data: { ...sealAccessToken(row.legacyAccessToken!), legacyAccessToken: null },
      });
      sealed += 1;
    }
  }
}
