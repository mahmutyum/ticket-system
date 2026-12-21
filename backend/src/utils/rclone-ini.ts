/**
 * Yedek hedefi rclone INI doğrulaması — `backup-service/lib.mjs`
 * `validateRcloneIni` ile BİREBİR aynı kurallar. Backend kaydederken, yedek
 * işçisi her kullanımda doğrular; backend imajı backup-service kodunu
 * içermediği için mantık kopyalanmıştır. `tests/services/rclone-ini.test.ts`
 * iki kopyayı aynı vakalarla sınar — biri değişirse diğeri de değişmelidir.
 *
 * Neden sıkı: serbest INI kabul edildiğinde webdav `bearer_token_command`,
 * sftp `ssh` gibi seçeneklerle yedek konteynerinde komut çalıştırılabiliyor;
 * `alias`/`combine` ve `:backend,host=…:` bağlantı dizeleriyle SSRF denetimi
 * atlanabiliyor; tür etiketi `local` verilip INI `s3` yazılarak uzak hedef için
 * zorunlu şifreleme delinebiliyordu.
 */

export const TARGET_TYPE_TO_RCLONE = {
  local: 'local',
  s3: 's3',
  gdrive: 'drive',
  ftp: 'ftp',
  sftp: 'sftp',
  webdav: 'webdav',
  smb: 'smb',
} as const;

export type BackupTargetType = keyof typeof TARGET_TYPE_TO_RCLONE;

const FORBIDDEN_KEY = /(^|_)command$|^ssh$|_file$|^exec$/i;

export function validateRcloneIni(ini: string, declaredType?: BackupTargetType): string {
  let section: string | null = null;
  const sections: string[] = [];
  const keys = new Map<string, string>();
  for (const raw of ini.split(/\r?\n/)) {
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
  const allowed: string[] = Object.values(TARGET_TYPE_TO_RCLONE);
  if (!allowed.includes(rcloneType)) {
    throw new Error(`İzin verilmeyen rclone türü: ${rcloneType || '(yok)'} — izinli: ${allowed.join(', ')}`);
  }
  if (declaredType !== undefined && TARGET_TYPE_TO_RCLONE[declaredType] !== rcloneType) {
    throw new Error(`Hedef türü (${declaredType}) ile rclone türü (${rcloneType}) uyuşmuyor`);
  }
  return rcloneType;
}
