import { z } from 'zod';
import { findPlaceholderSecrets } from './placeholders.js';

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

/** `15m`, `1h`, `7d` → saniye. Geçersizse null. */
export function durationSeconds(value: string): number | null {
  const m = /^(\d+)\s*([smhd])$/.exec(value.trim());
  return m ? Number(m[1]) * DURATION_UNITS[m[2]] : null;
}

function durationString(name: string, minSeconds: number, maxSeconds: number) {
  return z.string().refine((v) => {
    const s = durationSeconds(v);
    return s !== null && s >= minSeconds && s <= maxSeconds;
  }, { message: `${name}: birimli süre olmalı (ör. 15m, 1h, 7d) ve ${minSeconds}–${maxSeconds} sn aralığında` });
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string(),
  // Redis kimlik doğrulaması REDIS_URL içinde taşınır (redis://:<şifre>@host).
  // REDIS_PASSWORD backend tarafından OKUNMAZ — yalnızca docker-compose redis
  // container'ını `--requirepass` ile başlatırken kullanır. Burada zorunlu
  // tutulması okuyanı "backend bunu kullanıyor" sanmaya itiyordu.
  REDIS_URL: z.string(),
  JWT_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  // Birimli süre (s/m/h/d). Birimsiz sayı jsonwebtoken'da MİLİSANİYE sayılırdı
  // ("3600" → 3,6 sn); sınırsız değer de (ör. 365d) çalınan access token'ı geri
  // alınamaz kılardı — geçersizleştirme kaydı 24 saat tutulur.
  ACCESS_TOKEN_EXPIRY: durationString('ACCESS_TOKEN_EXPIRY', 60, 60 * 60).default('15m'),
  REFRESH_TOKEN_EXPIRY: durationString('REFRESH_TOKEN_EXPIRY', 60 * 60, 30 * 24 * 60 * 60).default('7d'),
  SMTP_HOST: z.string(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_SECURE: z.string().default('false').transform(v => v === 'true'),
  SMTP_USER: z.string(),
  SMTP_PASS: z.string(),
  SMTP_FROM: z.string(),
  SMS_GATEWAY_URL: z.string().optional(),
  SMS_GATEWAY_API_KEY: z.string().optional(),
  SMS_SENDER: z.string().optional(),
  // Primary canonical URL (tracking link e-postalarında, vs. kullanılır).
  // Birden fazla FQDN destekliyorsan virgülle ayır; ilk değer canonical sayılır,
  // tamamı CORS whitelist'ine eklenir.
  APP_URL: z.string(),
  APP_NAME: z.string().default('IT Destek Sistemi'),
  MAX_FILE_SIZE: z.coerce.number().default(26214400),
  UPLOAD_DIR: z.string().default('/app/uploads'),
  /**
   * Depolama sürücüsü (v1.3): ekler ve logolar yerel diske mi, S3-uyumlu object
   * storage'a mı yazılır? İndirme yetkilendirmesi HER İKİSİNDE de backend'de
   * kalır (public bucket yok). Sürücü globaldir — mevcut yerel dosyalar sürücü
   * s3'e alındığında servis edilmez; geçişten önce dosyalar taşınmalıdır.
   */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  S3_ENDPOINT: z.string().optional().or(z.literal('').transform(() => undefined)),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().optional().or(z.literal('').transform(() => undefined)),
  S3_ACCESS_KEY_ID: z.string().optional().or(z.literal('').transform(() => undefined)),
  S3_SECRET_ACCESS_KEY: z.string().optional().or(z.literal('').transform(() => undefined)),
  /** MinIO/R2 gibi path-style endpoint'ler için true. */
  S3_FORCE_PATH_STYLE: z.string().default('false').transform((v) => v === 'true'),
  CREDENTIALS_ENC_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'CREDENTIALS_ENC_KEY 64 karakterlik hex olmalı (32 byte)'),
  // Ayrıcalıklı hesaplarda (admin/it_manager) MFA kurulu değilse panelde uyarı
  // göster. Zorunluluk DEĞİL — sadece bilinçli bir hatırlatma. Kapatmak için
  // MFA_WARNING_ENABLED=false.
  MFA_WARNING_ENABLED: z.string().default('true').transform((v) => v !== 'false'),
  // Swagger UI (/docs) tüm endpoint listesini yayınlar. İç ağda kabul edilebilir;
  // internete açık bir kurulumda kapatılabilsin diye bayrağa bağlı.
  ENABLE_API_DOCS: z.string().default('true').transform((v) => v !== 'false'),
  // SMTP/IMAP/LDAP/OIDC hedeflerinde kurum içi ağ adreslerine izin ver (şirket içi
  // Exchange, AD, Keycloak). Loopback ve bulut metadata her durumda engelli kalır.
  ALLOW_PRIVATE_INTEGRATION_HOSTS: z.string().default('false').transform((v) => v === 'true'),
  // false (varsayılan): SMTP/IMAP 'secure' kapalıyken STARTTLS ZORUNLU. Aksi halde
  // sunucu (ya da araya giren biri) STARTTLS sunmazsa parola açık metin gider.
  // Yalnızca TLS desteklemeyen iç ağ relay'i için true yapılır.
  ALLOW_PLAINTEXT_MAIL_TRANSPORT: z.string().default('false').transform((v) => v === 'true'),
  // Gelen e-postada gönderen doğrulaması: Authentication-Results açıkça
  // başarısızsa (DMARC fail, SPF fail + DKIM yok) ileti her durumda işlenmez.
  // true ise doğrulama bilgisi OLMAYAN ileti de reddedilir — M365/Gmail bu
  // başlığı her zaman ekler; başlık eklemeyen şirket içi IMAP sunucularında
  // false bırakın.
  INBOUND_MAIL_REQUIRE_AUTH: z.string().default('false').transform((v) => v === 'true'),
  // Prometheus /metrics için Bearer token. Boşsa uç kapalıdır (404) — /api/* dış
  // proxy'den erişilebildiği için metrikler kimliksiz yayınlanmaz. En az 24 karakter.
  METRICS_TOKEN: z.string().min(24).optional().or(z.literal('').transform(() => undefined)),

  /**
   * Zamanlanmış görev ve yedekleme varsayılanları (v1.2). Bunlar ENV
   * VARSAYILANLIDIR: ScheduledJob tablosuna ilk kayıt sırasında yazılırlar;
   * panelden yapılan değişiklik DB'de saklanır ve önceliklidir (yol haritası §v1.2-6).
   */
  BACKUP_TZ: z.string().default('UTC'),
  BACKUP_CRON: z.string().default('0 3 * * *'),
  BACKUP_VERIFY_CRON: z.string().default('0 5 * * 0'),
  BACKUP_RETENTION_DAILY: z.coerce.number().int().min(1).max(365).default(7),
  BACKUP_RETENTION_WEEKLY: z.coerce.number().int().min(1).max(104).default(4),
  BACKUP_RETENTION_MONTHLY: z.coerce.number().int().min(1).max(120).default(6),
  /**
   * `age` açık anahtarı (age1...) — uzak yedek hedeflerine yüklemeden önce arşiv
   * bununla şifrelenir. `environment.snapshot` sır içerdiği için uzak hedef
   * tanımlıysa bu değer ZORUNLUDUR; şifreli arşivin çözüme anahtarı sistemde
   * tutulmaz (özel anahtar operatördedir). Yerel-disk hedefinde opsiyonel.
   */
  BACKUP_ENCRYPTION_RECIPIENT: z.string().optional().or(z.literal('').transform(() => undefined)),

  /**
   * Kaç reverse proxy hop'una güvenilecek. Rate limiting'in TAMAMI buna bağlıdır.
   *
   * Daha önce kodda sabit `trustProxy: true` vardı: bu, X-Forwarded-For zincirinin
   * TAMAMINA güven demektir ve `request.ip` zincirin EN SOLUNU alır — yani
   * istemcinin gönderdiği değeri. nginx `$proxy_add_x_forwarded_for` ile
   * istemcininkine EKLEDİĞİ için sahte giriş hayatta kalıyordu. Sonuç: saldırgan
   * her istekte `X-Forwarded-For: <rastgele>` gönderip her seferinde taze bir
   * rate-limit kovası alıyordu — login 5/dk dahil TÜM limitler geçersizdi
   * (lockout da olmadığı için sessiz sınırsız brute force). Ters yönde de
   * kullanılabiliyordu: kurbanın IP'siyle kovayı doldurup onu kilitlemek.
   *
   * Güven sınırı frontend nginx'tir (ya da dahili proxy profilindeki nginx):
   * X-Forwarded-For'u istemciden almaz, `REAL_IP_FROM` ile çözdüğü tek adresle
   * DEĞİŞTİRİR. Bu yüzden her topolojide doğru değer 1'dir (NPM arkasında da).
   *
   * Fazla vermek tehlikelidir (istemcinin uydurduğu IP'ye güvenilir), az vermek
   * yalnızca hassasiyeti düşürür (herkes proxy'nin IP'sinden görünür). Bu yüzden
   * güvenli tarafa, 1'e varsayılıyor.
   *
   * Hop sayısıyla birlikte her güvenilen hop'un iç ağ/loopback adresi olması şartı
   * aranır (`utils/trust-proxy.ts`). Alternatif: proxy'lerin IP/CIDR listesi
   * (ör. `172.18.0.0/16`) — Fastify'a olduğu gibi geçer.
   */
  TRUST_PROXY: z
    .string()
    .default('1')
    .refine(
      v => /^\d+$/.test(v.trim()) ? Number(v) <= 10 : v.split(',').every(p => /^[0-9a-fA-F:.]+(\/\d{1,3})?$|^(loopback|linklocal|uniquelocal)$/.test(p.trim())),
      { message: 'TRUST_PROXY: 0-10 arası hop sayısı ya da virgülle ayrılmış IP/CIDR listesi' },
    ),
})
  /**
   * Access ve refresh secret'ları FARKLI olmalı.
   *
   * Token türü artık JWT'de `type` claim'i ile zorlanıyor, ama secret ayrımı
   * ikinci savunma katmanıdır ve şimdiye kadar yalnızca .env.example'da bir
   * yorum olarak "isteniyordu". Tek bir kopyala-yapıştır ikisini eşitleyebilir
   * ve bunu hiçbir şey uyarmazdı.
   */
  .refine((d) => d.JWT_SECRET !== d.JWT_REFRESH_SECRET, {
    message: 'JWT_SECRET ve JWT_REFRESH_SECRET birbirinden FARKLI olmalı',
    path: ['JWT_REFRESH_SECRET'],
  })
  // STORAGE_DRIVER=s3 seçilmişse S3 bağlantı bilgileri ZORUNLUDUR — eksikle
  // açılış, ilk yüklemede belirsiz bir hata vermesin.
  .refine(
    (d) =>
      d.STORAGE_DRIVER !== 's3' ||
      Boolean(d.S3_BUCKET && d.S3_ACCESS_KEY_ID && d.S3_SECRET_ACCESS_KEY),
    {
      message:
        'STORAGE_DRIVER=s3 için S3_BUCKET, S3_ACCESS_KEY_ID ve S3_SECRET_ACCESS_KEY zorunludur',
      path: ['S3_BUCKET'],
    },
  );

export type Env = z.infer<typeof envSchema>;

export type AppConfig = Env & {
  /** Tüm kabul edilen FQDN origin'leri (CORS whitelist için). */
  APP_ORIGINS: string[];
  /** Canonical URL — e-posta tracking link'lerinde kullanılır. */
  CANONICAL_URL: string;
  /** ACCESS_TOKEN_EXPIRY / REFRESH_TOKEN_EXPIRY saniye olarak (Redis TTL'leri bundan türetilir). */
  ACCESS_TOKEN_TTL_SECONDS: number;
  REFRESH_TOKEN_TTL_SECONDS: number;
};

function loadConfig(): AppConfig {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid environment variables:', result.error.format());
    process.exit(1);
  }
  if (result.data.NODE_ENV === 'production') {
    const placeholders = findPlaceholderSecrets(result.data);
    if (placeholders.length) {
      console.error(
        `Production'da yer tutucu (placeholder) sırlarla açılış reddedildi: ${placeholders.join(', ')}. ` +
          'Bu değerler public .env.example dosyasındadır; `openssl rand -hex 32` ile yenilerini üretin.',
      );
      process.exit(1);
    }
  }
  const origins = result.data.APP_URL
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (origins.length === 0) {
    console.error('APP_URL must contain at least one URL');
    process.exit(1);
  }
  return {
    ...result.data,
    APP_ORIGINS: origins,
    CANONICAL_URL: origins[0],
    ACCESS_TOKEN_TTL_SECONDS: durationSeconds(result.data.ACCESS_TOKEN_EXPIRY)!,
    REFRESH_TOKEN_TTL_SECONDS: durationSeconds(result.data.REFRESH_TOKEN_EXPIRY)!,
  };
}

export const config = loadConfig();
