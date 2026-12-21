import crypto from 'node:crypto';

/**
 * Yedekleme servisinin SAF yardımcıları — G/Ç yok, sahte DB yok.
 * Backend birim testleri bu dosyayı doğrudan içe aktarır (bkz. backend/tests/services/backup-lib.test.ts);
 * bu yüzden burada backend koduna bağımlılık YOKTUR ve sadece Node stdlib kullanılır.
 */

// ==================== ŞİFRELEME ====================
// Format backend/src/utils/crypto.ts ile BİREBİR ortaktır ("iv:authTag:cipher" base64,
// AES-256-GCM). Buraya kopyalanmıştır çünkü backup imajı backend kodunu/derlemesini
// paylaşmaz; format değişirse İKİ yer de birlikte değişmelidir.

/** "iv:authTag:cipher" (base64) formatını çözer. Bozuksa hata fırlatır. */
export function decryptPayload(payload, keyHex) {
  if (!keyHex || !/^[0-9a-fA-F]{64}$/.test(keyHex)) {
    throw new Error('CREDENTIALS_ENC_KEY 64 karakterlik hex (32 byte) olmalı');
  }
  const [ivB64, tagB64, dataB64] = String(payload).split(':');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Geçersiz şifreli veri formatı');
  const key = Buffer.from(keyHex, 'hex');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  // Etiket/IV uzunluğu sabit (bkz. backend/src/utils/crypto.ts): kısaltılmış etiket reddedilir.
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Geçersiz şifreli veri formatı');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

/**
 * Hedef yapılandırmasını çözümler: configEnc AES-256-GCM ile şifreli
 * rclone config INI metnidir. Konvansiyon: remote adı KESİN `target` olmalıdır —
 * worker rclone'u `--config <geçici dosya>` ile çağırır ve yolu `target:<prefix>`
 * olarak adresler. Örnek (S3):
 *
 *   [target]
 *   type = s3
 *   provider = AWS
 *   access_key_id = ...
 *   secret_access_key = ...
 *   endpoint = https://s3.example.com
 *   region = eu-central-1
 *
 * Döndürür: { remote: 'target', ini: string }
 */
export function parseTargetConfig(configEnc, keyHex) {
  const ini = decryptPayload(configEnc, keyHex);
  if (!/^\s*\[target\]\s*$/m.test(ini)) {
    throw new Error('Hedef yapılandırması [target] adında bir rclone remote içermeli');
  }
  return { remote: 'target', ini };
}

/** INI metnindeki endpoint/url değerlerini çıkarır (SSRF denetimi için). */
export function extractHostsFromIni(ini) {
  const hosts = [];
  for (const m of String(ini).matchAll(/^\s*(?:endpoint|url|host)\s*=\s*(\S+)\s*$/gim)) {
    try {
      hosts.push(new URL(m[1]).hostname);
    } catch {
      // URL olmayan değer (ör. düz host adı) — olduğu gibi bırak, net-guard çözer.
      hosts.push(m[1]);
    }
  }
  return hosts;
}

// ==================== SAĞLIK KONTROLLERİ ====================

/** Sıfır/bozuk dump koruması: bu boyutun altındaki dump başarısız sayılır. */
export const MIN_DUMP_BYTES = 8192;

/** Dump boyutu sağduyu kontrolü — sorun varsa hata metni, yoksa null döner. */
export function checkDumpSanity(dumpBytes) {
  if (!Number.isFinite(dumpBytes) || dumpBytes <= 0) return 'dump üretilemedi (0 byte)';
  if (dumpBytes < MIN_DUMP_BYTES) return `dump şüpheli küçük (${dumpBytes} byte < ${MIN_DUMP_BYTES})`;
  return null;
}

/**
 * Yedekten ÖNCE disk alanı kontrolü: mevcut en büyük arşivin 2 katı + 256 MB
 * tampon ya da en az 1 GB — hangisi büyükse o kadar alan ister.
 */
export function requiredFreeBytes(largestExistingBytes = 0) {
  return Math.max(largestExistingBytes * 2 + 256 * 1024 * 1024, 1024 * 1024 * 1024);
}

// ==================== GFS ROTASYONU ====================

/**
 * GFS (Grandfather-Father-Son) seçimi: hangi yedeklerin SAKLANACAğını döner.
 *
 * - `daily`  : son N ayri günün en yeni yedeği
 * - `weekly` : son N ayri ISO haftasının (Pazartesi başlangıç) en yeni yedeği
 * - `monthly`: son N ayri ayın en yeni yedeği
 * - Kümeler kesişebilir (aynı yedek hem günlük hem haftalık olabilir) — UNION saklanır.
 * - EN YENİ yedek her koşulda saklanır: "son başarılı yedek hiçbir koşulda silinmez".
 *
 * `entries`: [{ key: string, stamp: Date }] — dönen değer saklanacak `key`lerin Set'i.
 * Yalnızca `stale` olarak işaretlenenler silinir; `minKeepCount` adetten az kayıt
 * varsa hiçbir şey silinmez (yeni kurulumda boş geçmişi budamayalım).
 */
export function selectGfsKeep(entries, retention, now = new Date()) {
  const { daily = 7, weekly = 4, monthly = 6 } = retention;
  const sorted = [...entries].sort((a, b) => b.stamp.getTime() - a.stamp.getTime());
  const keep = new Set();
  if (sorted.length === 0) return keep;
  keep.add(sorted[0].key); // son başarılı yedek asla silinmez

  const seenDays = new Set();
  const seenWeeks = new Set();
  const seenMonths = new Set();
  for (const entry of sorted) {
    const d = entry.stamp;
    const dayKey = d.toISOString().slice(0, 10);
    // ISO hafta: Pazartesi başlangıçlı hafta numarası
    const weekKey = isoWeekKey(d);
    const monthKey = d.toISOString().slice(0, 7);
    if (seenDays.size < daily) seenDays.add(dayKey);
    if (seenWeeks.size < weekly) seenWeeks.add(weekKey);
    if (seenMonths.size < monthly) seenMonths.add(monthKey);
    if (seenDays.has(dayKey) || seenWeeks.has(weekKey) || seenMonths.has(monthKey)) {
      keep.add(entry.key);
    }
  }
  return keep;
}

function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7; // Pazar = 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// ==================== HEDEF YAPILANDIRMASI DOĞRULAMA ====================
// backend/src/utils/rclone-ini.ts ile BİREBİR aynı kurallar (backend kaydederken,
// işçi her kullanımda doğrular). Biri değişirse diğeri de değişmelidir —
// backend/tests/services/rclone-ini.test.ts iki kopyayı aynı vakalarla sınar.

/** Panel tür etiketi → izinli rclone `type` değeri. */
export const TARGET_TYPE_TO_RCLONE = {
  local: 'local',
  s3: 's3',
  gdrive: 'drive',
  ftp: 'ftp',
  sftp: 'sftp',
  webdav: 'webdav',
  smb: 'smb',
};

/**
 * Yerel komut çalıştıran ya da yerel dosya okuyan seçenekler:
 * `bearer_token_command` (webdav), `password_command`, sftp `ssh` (harici ssh
 * ikilisi + argümanlar), `*_file` (key_file, service_account_file …).
 */
const FORBIDDEN_KEY = /(^|_)command$|^ssh$|_file$|^exec$/i;

/**
 * Admin'in girdiği rclone INI'sini sıkı biçimde doğrular. Serbest INI eskiden
 * yalnızca `[target]` varlığına bakılarak kabul ediliyordu: webdav
 * `bearer_token_command = sh -c …` ile yedek konteynerinde (tüm .env ve
 * CREDENTIALS_ENC_KEY erişimli) komut çalıştırılabiliyor, `alias`/`combine` ile
 * SSRF denetimi atlanabiliyor, tür etiketi `local` yapılıp INI `s3` verilerek
 * şifreleme zorunluluğu delinebiliyordu.
 *
 * Döner: rclone `type` değeri. Kural dışı her durumda hata fırlatır.
 */
export function validateRcloneIni(ini, declaredType) {
  const lines = String(ini).split(/\r?\n/);
  let section = null;
  const sections = [];
  const keys = new Map();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1].trim();
      sections.push(section);
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) throw new Error(`Geçersiz rclone yapılandırma satırı: ${line.slice(0, 60)}`);
    if (section === null) throw new Error('rclone yapılandırması [target] bölümüyle başlamalı');
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();
    if (FORBIDDEN_KEY.test(key)) throw new Error(`İzin verilmeyen rclone seçeneği: ${key} (yerel komut/dosya erişimi)`);
    if (keys.has(key)) throw new Error(`Tekrarlanan rclone seçeneği: ${key}`);
    if (value.startsWith(':')) throw new Error(`Bağlantı dizesi (":…") değerleri kabul edilmez: ${key}`);
    keys.set(key, value);
  }
  if (sections.length !== 1 || sections[0] !== 'target') {
    throw new Error('rclone yapılandırması yalnızca tek bir [target] bölümü içermeli');
  }
  const rcloneType = (keys.get('type') ?? '').toLowerCase();
  const allowed = Object.values(TARGET_TYPE_TO_RCLONE);
  if (!allowed.includes(rcloneType)) {
    throw new Error(`İzin verilmeyen rclone türü: ${rcloneType || '(yok)'} — izinli: ${allowed.join(', ')}`);
  }
  if (declaredType !== undefined && TARGET_TYPE_TO_RCLONE[declaredType] !== rcloneType) {
    throw new Error(`Hedef türü (${declaredType}) ile rclone türü (${rcloneType}) uyuşmuyor`);
  }
  return rcloneType;
}

/**
 * Hata metinlerinden bağlantı dizesi parolalarını ayıklar (pg_dump/psql/rclone
 * hataları argv'yi içerebilir; bu metin panele ve admin e-postasına gider).
 */
export function scrubSecrets(message, secrets = []) {
  let out = String(message).replace(/([a-z][a-z0-9+.-]*:\/\/[^:/@\s]*:)[^@\s]*@/gi, '$1***@');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join('***');
  }
  return out;
}

/**
 * postgresql:// adresini libpq bağlantı argümanlarına ve ortamına çevirir.
 * Parola ARGV'de değil PGPASSWORD ortam değişkeninde taşınır (argv `ps` ile ve
 * execFile hata mesajlarında görünür).
 */
export function pgConnection(databaseUrl, database) {
  const url = new URL(databaseUrl);
  const db = database ?? decodeURIComponent(url.pathname.replace(/^\//, ''));
  const args = ['-h', url.hostname, '-p', url.port || '5432', '-U', decodeURIComponent(url.username), '-d', db];
  const env = { PGPASSWORD: decodeURIComponent(url.password) };
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  return { args, env, password: env.PGPASSWORD };
}
