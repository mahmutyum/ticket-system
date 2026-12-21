/**
 * Production'da `.env.example`'daki yer tutucu değerlerle açılışı engeller.
 *
 * Repo public olduğu için `.env.example` içindeki değerler de herkese açıktır.
 * `JWT_SECRET`/`JWT_REFRESH_SECRET` placeholder'ları uzunluk (≥32) kuralını
 * geçtiği için şimdiye kadar hiçbir şey operatörü durdurmuyordu: değiştirilmemiş
 * bir kurulumda herkes kendi admin access token'ını imzalayabilirdi. Coolify
 * panelini `.env.example`'dan doldurduğu için bu senaryo gerçekçi.
 *
 * `scripts/check-production-env.sh` aynı kontrolü yapar ama elle çalıştırılır;
 * bu modül aynı ilkeyi açılışa taşır (fail-closed).
 */

/** Sırrı ya da sır içeren bağlantı dizesini taşıyan değişkenler. */
export const SECRET_ENV_KEYS = [
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'CREDENTIALS_ENC_KEY',
  'DATABASE_URL',
  'REDIS_URL',
  'SMTP_PASS',
  'METRICS_TOKEN',
  'S3_SECRET_ACCESS_KEY',
] as const;

/** `.env.example` ve dokümanlarda kullanılan yer tutucu kalıpları. */
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /changeme/i,
  /change[_-]?me/i,
  /your[_-]?(secret|password|key|token)/i,
  /^(secret|password|test|example)$/i,
];

/** Yer tutucu bırakılmış sır değişkenlerinin adlarını döner (değerleri değil). */
export function findPlaceholderSecrets(env: Record<string, unknown>): string[] {
  return SECRET_ENV_KEYS.filter((key) => {
    const value = env[key];
    return typeof value === 'string' && value !== '' && PLACEHOLDER_PATTERNS.some((p) => p.test(value));
  });
}
