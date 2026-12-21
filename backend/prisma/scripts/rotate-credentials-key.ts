/**
 * CREDENTIALS_ENC_KEY rotasyonu.
 *
 * `CREDENTIALS_ENC_KEY` ile şifrelenmiş TÜM sütunları eski anahtarla çözer, yeni
 * anahtarla yeniden şifreler. Şifrelenen alanların tek doğruluk kaynağı aşağıdaki
 * `ENCRYPTED_FIELDS` listesidir; `tests/utils/rotate-key-coverage.test.ts` şemadaki
 * her `*Enc` alanının listede olduğunu doğrular (eskiden liste elle tutuluyordu ve
 * webhook, SSO, posta kutusu ve yedek hedefi sırları atlanıyordu: rotasyondan sonra
 * bunlar çözülemez hâle geliyor, eski anahtar da onlar için geçerli kalıyordu).
 *
 * Tüm güncellemeler TEK transaction'dadır: bir kayıt çözülemezse (yanlış eski
 * anahtar, bozuk veri) hiçbir şey yazılmaz — yarı döndürülmüş bir veritabanı olmaz.
 *
 * Neden ayrı bir script: `utils/crypto.ts` anahtarı tek bir env'den (getKey) okur,
 * yani aynı anda iki anahtar tutamaz. Burada çöz/şifrele fonksiyonları anahtarı
 * PARAMETRE alır, böylece eski→yeni geçiş tek process içinde yapılabilir.
 *
 * Kullanım:
 *   CREDENTIALS_ENC_KEY_OLD=<eski64hex> \
 *   CREDENTIALS_ENC_KEY=<yeni64hex> \
 *   docker compose exec backend npx tsx prisma/scripts/rotate-credentials-key.ts [--commit]
 *
 * --commit olmadan KURU ÇALIŞMA yapar (hiçbir şey yazılmaz), sadece kaç kayıt
 * etkileneceğini raporlar. Önce kuru çalıştır, sayıları doğrula, sonra --commit.
 *
 * ADIMLAR (öneri):
 *   1) Yeni anahtar üret:  openssl rand -hex 32
 *   2) Yedek al (DB dump).
 *   3) Bu script'i --commit ile çalıştır (OLD=mevcut, yeni=hedef).
 *   4) .env'de CREDENTIALS_ENC_KEY'i yeni değere çevir, backend'i yeniden başlat.
 *   5) Bir kayıt "reveal" edip doğrula.
 */
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../src/generated/prisma/client.js';

const ALGO = 'aes-256-gcm';

function keyFromEnv(name: string): Buffer {
  const hex = process.env[name];
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`${name} 64 karakterlik hex (32 byte) olmalı`);
  }
  return Buffer.from(hex, 'hex');
}

function looksEncrypted(value: string): boolean {
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) return false;
  try {
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    if (iv.toString('base64') !== ivB64 || tag.toString('base64') !== tagB64) return false;
    return iv.length === 12 && tag.length === 16;
  } catch {
    return false;
  }
}

function decryptWith(key: Buffer, payload: string): string {
  const [ivB64, tagB64, dataB64] = payload.split(':');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Geçersiz şifreli veri formatı');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  // Etiket/IV uzunluğu sabit (bkz. src/utils/crypto.ts): kısaltılmış etiket reddedilir.
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Geçersiz şifreli veri formatı');
  const decipher = crypto.createDecipheriv(ALGO, key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

function encryptWith(key: Buffer, plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
}

/** Eski anahtarla çöz, yeni anahtarla şifrele. Anahtar yanlışsa GCM tag doğrulaması patlar. */
function reencrypt(oldKey: Buffer, newKey: Buffer, payload: string): string {
  return encryptWith(newKey, decryptWith(oldKey, payload));
}

/**
 * Şifreli alanlar. `plaintextAllowed`: eski kurulumlarda düz metin olabilir
 * (yalnızca şifreli görünenler döndürülür; düz metin ayrı migration'a aittir).
 */
export const ENCRYPTED_FIELDS: ReadonlyArray<{ model: string; fields: string[]; plaintextAllowed?: boolean }> = [
  { model: 'credentialEntry', fields: ['passwordEnc', 'notesEnc'] },
  { model: 'staff', fields: ['mfaSecretEnc'] },
  { model: 'companySmtp', fields: ['pass'], plaintextAllowed: true },
  { model: 'companyMailbox', fields: ['secretEnc', 'refreshTokenEnc'] },
  { model: 'identityProvider', fields: ['secretEnc'] },
  { model: 'webhook', fields: ['urlEnc', 'secretEnc'] },
  { model: 'backupTarget', fields: ['configEnc'] },
  { model: 'ticket', fields: ['accessTokenEnc'] },
  { model: 'auditChainState', fields: ['keyEnc'] },
];

type Delegate = {
  findMany(args: unknown): Promise<Array<Record<string, string | null>>>;
  update(args: unknown): Promise<unknown>;
};

async function main() {
  const commit = process.argv.includes('--commit');
  const oldKey = keyFromEnv('CREDENTIALS_ENC_KEY_OLD');
  const newKey = keyFromEnv('CREDENTIALS_ENC_KEY');

  if (Buffer.compare(oldKey, newKey) === 0) {
    throw new Error('CREDENTIALS_ENC_KEY_OLD ve CREDENTIALS_ENC_KEY aynı — rotasyona gerek yok');
  }

  // Prisma 7: pg driver adapter zorunlu — config modülü yüklenmez (bkz. prisma/seed.ts).
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
  });
  const stats: Record<string, number> = {};
  let skippedPlaintext = 0;

  try {
    await prisma.$transaction(async (tx) => {
      for (const spec of ENCRYPTED_FIELDS) {
        const delegate = (tx as unknown as Record<string, Delegate>)[spec.model];
        const select = Object.fromEntries([['id', true], ...spec.fields.map((f) => [f, true])]);
        const rows = await delegate.findMany({ select });
        for (const row of rows) {
          const data: Record<string, string> = {};
          for (const field of spec.fields) {
            const value = row[field];
            if (!value) continue;
            if (spec.plaintextAllowed && !looksEncrypted(value)) {
              skippedPlaintext++;
              continue;
            }
            // Çözülemezse (yanlış eski anahtar / bozuk veri) hata fırlar ve
            // transaction'ın TAMAMI geri alınır.
            data[field] = reencrypt(oldKey, newKey, value);
            const key = `${spec.model}.${field}`;
            stats[key] = (stats[key] ?? 0) + 1;
          }
          if (commit && Object.keys(data).length) {
            await delegate.update({ where: { id: row.id }, data });
          }
        }
      }
    }, { timeout: 10 * 60_000, maxWait: 30_000 });

    console.log(commit ? '✔ Rotasyon UYGULANDI' : '🔎 KURU ÇALIŞMA (yazılmadı) — --commit ile uygula');
    for (const [key, count] of Object.entries(stats)) console.log(`  ${key}: ${count}`);
    console.log(`  düz metin (atlandı, önce db:encrypt-smtp): ${skippedPlaintext}`);
  } finally {
    await prisma.$disconnect();
  }
}

// Yalnızca doğrudan çalıştırıldığında (testler ENCRYPTED_FIELDS'i içe aktarır).
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error('Rotasyon başarısız:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
