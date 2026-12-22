# Kurulum

[🇬🇧 English](installation.md) · 🇹🇷 **Türkçe**

- [Gereksinimler](#gereksinimler)
- [Geliştirme ortamı](#geliştirme-ortamı)
- [Ortam değişkenleri](#ortam-değişkenleri)
- [Production](#production)
- [Coolify + Nginx Proxy Manager](#coolify--nginx-proxy-manager)
- [Veritabanı migration'ları](#veritabanı-migrationları)
- [Mevcut veritabanını baseline'leme](#mevcut-veritabanını-baselineleme)
- [Yerel araçlarla bağlanma](#yerel-araçlarla-bağlanma)
- [Sorun giderme](#sorun-giderme)

---

## Gereksinimler

- **Docker** ve **Docker Compose** (v2, `docker compose` komutu).
- Başka hiçbir şey gerekmez — Node.js, PostgreSQL ve Redis container içinde çalışır.
- Şifre üretmek için `openssl` (macOS/Linux'ta hazır gelir).

---

## Geliştirme ortamı

```bash
git clone https://github.com/mahmutyum/ticket-system.git
cd ticket-system
cp .env.example .env
```

`.env` içindeki `changeme_*` değerlerini doldur ([aşağıdaki tabloya](#ortam-değişkenleri) bak),
sonra:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

Bu komut:
- Postgres ve Redis'i ayağa kaldırır, sağlıklı olmalarını bekler.
- Veritabanı şemasını uygular (`prisma migrate deploy`).
- Backend'i `tsx watch` ile (hot reload), frontend'i `vite` ile başlatır.
- `NODE_ENV`'i `development`'a çeker: okunabilir log, açık hata detayları.

Kaynak kodu bind-mount edilir — `backend/src` veya `frontend/src` içinde yaptığın değişiklik
container'ı yeniden başlatmadan yansır.

Örnek veriyi yükle (3 şirket, lokasyonlar, kategoriler, personel, şablonlar):

```bash
docker compose exec backend npx tsx prisma/seed.ts
```

Talepler, görevler, raporlar, yerinde destek ve şifre kasası ekranlarını dolu
veriyle değerlendirmek için ardından sentetik detay seed'ini çalıştır:

```bash
docker compose exec backend npm run db:seed:demo
```

Detay seed'i tekrar çalıştırılabilir ve yalnızca açıkça `DEMO` olarak işaretlenen
kurgusal kayıtları yönetir. Gerçek sistem, kişi veya parola verisi içermez ve
`NODE_ENV=production` olduğunda çalışmayı reddeder.

| Adres | Ne |
|---|---|
| http://localhost:1111 | Arayüz (public portal + staff paneli) |
| http://localhost:1111/staff/login | Staff girişi |
| http://localhost:4000/docs | API endpoint listesi (Swagger UI) |
| http://localhost:4000/health/live | Process canlılık kontrolü |
| http://localhost:4000/health/ready | PostgreSQL + Redis hazır olma kontrolü |

**Seed giriş bilgileri:** `admin@company.com` / `admin123` · `manager@company.com` / `staff123` · `it@company.com` / `staff123`

> ⚠️ Seed yalnızca demo içindir. `prisma/seed.ts`'i production veritabanına karşı çalıştırma.

Durdurmak için `Ctrl+C`. Veriyi de silmek için:

```bash
docker compose down -v   # -v volume'ları da siler: veritabanı sıfırlanır
```

---

## Ortam değişkenleri

Tek doğruluk kaynağı [`.env.example`](../.env.example). Coolify kullanıyorsan bu değişkenleri
panelden yönetirsin — kod değişikliği gerekmez.

### Zorunlu — varsayılanı yok, boş bırakırsan backend açılmaz

| Değişken | Nasıl üretilir / ne yazılır |
|---|---|
| `JWT_SECRET` | `openssl rand -base64 48` — en az 32 karakter |
| `JWT_REFRESH_SECRET` | `openssl rand -base64 48` — `JWT_SECRET`'tan **farklı** olmalı |
| `CREDENTIALS_ENC_KEY` | `openssl rand -hex 32` — **tam 64 hex karakter** |
| `DB_PASSWORD` | Serbest. `DATABASE_URL` içine de aynısını yaz. |
| `REDIS_PASSWORD` | Serbest. `REDIS_URL` içine de aynısını yaz. |
| `DATABASE_URL` | `postgresql://<DB_USER>:<DB_PASSWORD>@postgres:5432/<DB_NAME>` |
| `REDIS_URL` | `redis://:<REDIS_PASSWORD>@redis:6379` |
| `APP_URL` | Sistemin erişileceği FQDN. Birden fazlaysa virgülle ayır. |
| `SMTP_HOST` `SMTP_USER` `SMTP_PASS` `SMTP_FROM` | Global SMTP. Zod bunları zorunlu tutar; e-posta göndermeyeceksen bile bir değer yazılmalı. |

> **`CREDENTIALS_ENC_KEY` hakkında:** Şifre kasasındaki (`/staff/passwords`) kayıtları
> AES-256-GCM ile şifreler. **Bu anahtarı kaybedersen veya değiştirirsen kasadaki tüm
> şifreler kalıcı olarak çözülemez hale gelir.** Doğrulama açılışta **tam 64 hex karakter**
> zorlar (`/^[0-9a-fA-F]{64}$/`); değeri `openssl rand -hex 32` ile üret. Anahtar döndürme
> için `npm run db:rotate-credentials-key` script'i vardır (`prisma/scripts/`).

> **`REDIS_PASSWORD` neden iki yerde?** Hem `redis` container'ı `--requirepass` ile
> başlatılırken hem de `REDIS_URL` içinde kullanılır. İkisi farklıysa backend Redis'e
> bağlanamaz. Aynı durum `DB_PASSWORD` / `DATABASE_URL` için de geçerli.

> **`APP_URL` ve CORS:** Virgülle ayrılmış liste alır. **İlk değer canonical sayılır** ve
> e-posta içindeki takip linklerinde kullanılır; **listenin tamamı** CORS whitelist'ine
> eklenir. Örn: `APP_URL=https://ticket.firma.com,https://destek.firma.com`

### Varsayılanı olan backend değişkenleri

| Değişken | Varsayılan | Ne işe yarar |
|---|---|---|
| `NODE_ENV` | `development` | `production`: JSON log, 500 hata detayları gizlenir |
| `PORT` | `4000` | Backend'in container içinde dinlediği port |
| `APP_NAME` | `IT Destek Sistemi` | Uygulama adı |
| `ACCESS_TOKEN_EXPIRY` | `15m` | Access token ömrü, birimli (`s`/`m`/`h`/`d`); 1 dk – 1 sa |
| `REFRESH_TOKEN_EXPIRY` | `7d` | Refresh token ömrü, birimli; 1 sa – 30 gün (oturum ayrıca girişten 30 gün sonra biter) |
| `SMTP_PORT` | `587` | |
| `SMTP_SECURE` | `false` | `true` ise TLS (genelde port 465) |
| `MAX_FILE_SIZE` | `26214400` (25 MB) | Dosya ekleme üst sınırı |
| `UPLOAD_DIR` | `/app/uploads` | Container içi yükleme dizini (volume'a bağlı) |
| `SMS_GATEWAY_URL` `SMS_GATEWAY_API_KEY` `SMS_SENDER` | — | Opsiyonel. Boşsa SMS gönderilmez. |
| `TRUST_PROXY` | `1` | Güvenilen reverse-proxy hop sayısı (bkz. "Production" bölümü) |
| `METRICS_TOKEN` | — (kapalı) | En az 24 karakter; tanımlıysa `/metrics` Bearer ile açılır (v1.1) |
| `ENABLE_API_DOCS` | `true` | İnternete açık kurulumlarda `false` yapın (v1.1) |
| `ALLOW_PRIVATE_INTEGRATION_HOSTS` | `false` | `true`: kurum içi SMTP/IMAP/LDAP/OIDC/webhook hedeflerine izin (v1.1) |
| `ALLOW_PLAINTEXT_MAIL_TRANSPORT` | `false` | `false`: `secure` kapalı SMTP/IMAP STARTTLS ile şifrelenmek zorunda, yoksa bağlantı başarısız. `true` yalnızca TLS desteklemeyen iç relay için |
| `INBOUND_MAIL_REQUIRE_AUTH` | `false` | `Authentication-Results`'ı açıkça başarısız (DMARC/SPF) gelen e-posta her zaman atılır; `true` doğrulama bilgisi hiç olmayanı da atar (M365/Gmail bu başlığı her zaman ekler) |
| `BACKUP_TZ` `BACKUP_CRON` `BACKUP_VERIFY_CRON` | `UTC` · `0 3 * * *` · `0 5 * * 0` | Yedekleme ve restore provası varsayılanları — ilk açılışta DB'ye yazılır, panel tercihi önceliklidir (v1.2) |
| `BACKUP_RETENTION_DAILY/WEEKLY/MONTHLY` | `7` / `4` / `6` | Yedek hedefi bazlı GFS saklama adetleri (v1.2) |
| `BACKUP_ENCRYPTION_RECIPIENT` | — | age açık anahtarı; **uzak hedef varsa zorunlu** — arşiv yüklenmeden şifrelenir (v1.2) |
| `STORAGE_DRIVER` | `local` | `s3`: ekler/logolar S3-uyumlu depoya yazılır (v1.3) — sürücü GLOBALDİR, geçişten önce dosyaları taşıyın |
| `S3_ENDPOINT` `S3_REGION` `S3_BUCKET` `S3_ACCESS_KEY_ID` `S3_SECRET_ACCESS_KEY` `S3_FORCE_PATH_STYLE` | — | `STORAGE_DRIVER=s3` için bucket/anahtarlar zorunlu; MinIO/R2'de endpoint + force-path-style (v1.3) |

### Otomatik yedekleme profili (v1.2)

Yedekleme servisi opsiyoneldir; ayrı bir profil ile çalışır:

```bash
docker compose --profile backup up -d
```

Hedef tanımlama, zamanlama ve çalışma geçmişi panelden (`/staff/backups`,
`/staff/scheduled-jobs`) yönetilir. Uzak hedeflerde `BACKUP_ENCRYPTION_RECIPIENT`
zorunludur; ayrıntı: [operasyon](operations.tr.md).

### Yalnızca Docker Compose'un kullandığı değişkenler

| Değişken | Varsayılan | Ne işe yarar |
|---|---|---|
| `FRONTEND_PORT` | `1111` | Host'a açılan tek port. NPM buraya forward eder. |
| `FRONTEND_BIND` | `0.0.0.0` | Portun dinlendiği arayüz; NPM aynı makinedeyse `127.0.0.1` |
| `REAL_IP_FROM` | — | NPM/Coolify proxy IP/CIDR (virgülle); `X-Forwarded-For`'a yalnızca bunlardan güvenilir |
| `PGADMIN_BIND` | `127.0.0.1` | pgAdmin yalnızca localhost'ta dinler (SSH tüneli kullanın) |
| `DB_NAME` | `ticketdb` | |
| `DB_USER` | `ticket` | |
| `BACKEND_PORT` `DB_PORT` `REDIS_PORT` | `4000` `5432` `6379` | Sadece `docker-compose.local.yml` aktifken host'a açılır |
| `NGINX_HTTP_PORT` `NGINX_HTTPS_PORT` | `80` `443` | Sadece `--profile proxy` ile |
| `PGADMIN_PORT` `PGADMIN_EMAIL` `PGADMIN_PASSWORD` | `5050` … | Sadece `--profile tools` ile |

---

## Production

### Seçenek A — hazır imajlar (GHCR, klon gerekmez)

Release hattı çok mimarili (amd64/arm64) imajları
[GHCR'a](https://github.com/mahmutyum/ticket-system/pkgs/container/ticket-system-backend) yayınlar:
`ticket-system-backend`, `ticket-system-frontend`, `ticket-system-backup`,
`ticket-system-proxy`. Etiket şeması: `:1.4.0` (kesin), `:1.4` (minor'un en güncel patch'i),
`:latest`.

```bash
mkdir ticket-system && cd ticket-system   # yalnızca .env + compose dosyası yeterli
cp /yol/.env.example .env                 # ya da repodan indirin
./scripts/check-production-env.sh .env    # repodan (klon veya ham indirme)
VERSION=1.4.0 docker compose -f docker-compose.hub.yml up -d
```

`VERSION`'u tam sürüme sabitlemek güncellemeyi açık hale getirir: release notlarını
okuduktan sonra elle yükseltin — otomatik güncelleme bilinçli olarak yoktur
(migration'lar yalnızca ileri sarar). Güncelleme: `docker compose -f docker-compose.hub.yml pull
&& docker compose -f docker-compose.hub.yml up -d`.

#### İmaj doğrulama (v1.4+)

v1.4'ten itibaren yayınlanan imajlar [cosign](https://docs.sigstore.dev/) ile anahtarsız
imzalanır ve SBOM + derleme kanıtı taşır. İmajın bu deponun sürüm hattında derlendiğini
çekmeden önce doğrulayabilirsiniz:

```bash
cosign verify ghcr.io/mahmutyum/ticket-system-backend:1.4.0 \
  --certificate-identity-regexp '^https://github.com/mahmutyum/ticket-system/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

v1.3.2 ve öncesindeki imajlar imzasızdır; doğrulama onlarda başarısız olur.

#### Konteyner sertleştirmesi (v1.4+)

Compose dosyaları her servisi `no-new-privileges`, `cap_drop: ALL` ve yalnızca açılış
hazırlığının gerektirdiği yetkilerle başlatır. Kendi `docker-compose.override.yml`
dosyanızla servislere kök yetkisi isteyen bir hazırlık adımı eklediyseniz (ör. farklı
sahiplikte bir volume) ilgili servise `cap_add` ile gereken yetkiyi ekleyin.

### Seçenek B — kaynaktan derleme

```bash
cp .env.example .env      # değerleri doldur
./scripts/check-production-env.sh .env
docker compose up -d --build
```

Ne olur:
- `backend` imajı derlenir, açılışta `prisma migrate deploy` çalışır, sonra `node dist/server.js`.
- Yalnızca `frontend` host'a açılır (`FRONTEND_PORT`). `backend`, `postgres`, `redis` sadece
  dahili `app-network` üzerindedir — host'a **expose edilmez**.
- `uploads` ve `pgdata` isimli volume'lar veriyi kalıcı tutar.

Production için `.env`'de mutlaka:
- `NODE_ENV=production`
- `APP_URL` gerçek FQDN(ler)in
- Tüm `changeme_*` değerleri gerçek, rastgele üretilmiş değerlerle değiştirilmiş

Dahili nginx proxy'ye ihtiyacın varsa (NPM/Coolify yoksa):

```bash
docker compose --profile proxy up -d --build
```

Bu profil `nginx/conf.d/default.conf`'u kullanır: HTTP→HTTPS yönlendirme, TLS 1.2/1.3,
rate limiting ve **RFC1918 özel ağlarla sınırlı IP whitelist** (dışarıdan gelen istek 403 alır).
`server_name` ve VPN subnet'lerini kendi ortamına göre düzenle. İmaja anahtar gömülmez:
`/etc/nginx/ssl/cert.pem` + `key.pem` yoksa ilk açılışta bu kuruluma özgü **self-signed** çift
üretilir (CN: `TLS_SELF_SIGNED_CN`) ve `proxy-ssl` volume'unda saklanır. Gerçek sertifika için
bu volume yerine `cert.pem` ve `key.pem` içeren `./nginx/ssl:/etc/nginx/ssl:ro` gibi bir bağlama kullan.

---

## Coolify + Nginx Proxy Manager

```
İnternet/VPN → NPM (SSL + FQDN) → frontend:1111 ─┬─ /          → SPA
                                                  ├─ /api/*     → backend:4000
                                                  └─ /uploads/* → backend:4000
```

1. Coolify'da repoyu ekle — `docker-compose.yml` otomatik algılanır.
2. Tüm `.env` değişkenlerini Coolify environment panelinden gir.
3. NPM'de proxy host oluştur:
   - **Domain Names:** `ticket.firma.com` (birden fazla yazılabilir)
   - **Scheme:** `http` · **Forward Hostname/IP:** Coolify host IP'si · **Forward Port:** `FRONTEND_PORT` (`1111`)
   - **Websockets Support: ON** — SSE (canlı güncelleme) için **zorunlu**
   - **Block Common Exploits:** ON
   - **SSL:** Let's Encrypt veya kendi sertifikan · **Force SSL:** ON · **HTTP/2:** ON
4. `APP_URL`'e NPM'de tanımladığın FQDN'lerin **tamamını** virgülle ayırarak yaz — aksi halde
   CORS istekleri reddeder.

**Gerçek istemci IP'si (rate limit, audit log):** güven sınırı frontend nginx'tir.
`X-Forwarded-For`'a ekleme yapmaz, çözdüğü istemci adresiyle DEĞİŞTİRİR ve bu başlığı yalnızca
`REAL_IP_FROM`'da listelenen proxy'lerden okur — NPM'in IP/CIDR'ını buraya yazın. Backend her
topolojide `TRUST_PROXY=1` kullanır. NPM'i atlayıp `FRONTEND_PORT`'a doğrudan bağlanan istemci
sahte başlıkla IP'sini seçemez. NPM aynı makinedeyse `FRONTEND_BIND=127.0.0.1` yapın; port
LAN/VPN'den hiç erişilmez. Kurulumdan sonra `X-Forwarded-For: 1.2.3.4` başlıklı bir istek
gönderip audit log'da `1.2.3.4` görünmediğini doğrulayın.

---

## Veritabanı migration'ları

Şema `backend/prisma/schema.prisma`'da, versiyonlanmış migration'lar
`backend/prisma/migrations/` altında tutulur.

- **Açılışta otomatik:** hem dev hem production compose'u `prisma migrate deploy` çalıştırır.
  Idempotent'tir — uygulanmış migration'ları atlar, her restart'ta güvenle çalışır.
- **Şema değiştirdiğinde yeni migration üret:**

  ```bash
  docker compose exec backend npx prisma migrate dev --name aciklayici_bir_ad
  ```

  Üretilen SQL'i **incele** ve commit'e dahil et.

> `prisma db push` **kullanma.** Migration geçmişini atlar ve `--accept-data-loss` ile
> sessizce kolon/tablo düşürebilir. Bu proje daha önce bu yöntemi kullanıyordu; artık
> versiyonlanmış migration'lara geçti.

### Mevcut veritabanını baseline'leme

`prisma db push` ile oluşturulmuş, hâlihazırda **çalışan** bir veritabanın varsa,
`migrate deploy` şunu der:

```
Error: P3005 The database schema is not empty.
```

Çünkü Prisma tabloları görüyor ama uygulanmış hiçbir migration kaydı bulamıyor. Bir kereye
mahsus baseline gerekir.

**1. Önce şemanın gerçekten eşleştiğini doğrula.** Çıktı boşsa veritabanın `0_init` ile
birebir aynıdır:

```bash
docker compose exec backend npx prisma migrate diff \
  --from-config-datasource \
  --to-schema prisma/schema.prisma \
  --script
```

(Prisma 7 sözdizimi, v1.3.2'den beri zorunlu — eski `--from-url` / `--to-schema-datamodel`
seçenekleri artık yok. Veri kaynağı `backend/prisma.config.ts` dosyasından okunur.)

**2. Çıktı boşsa** `0_init`'i uygulanmış olarak işaretle (SQL çalıştırmaz, sadece kaydeder):

```bash
docker compose exec backend npx prisma migrate resolve --applied 0_init
```

**3. Çıktı boş değilse** veritabanın şemadan sapmış demektir. Yukarıdaki SQL aradaki farktır —
**otomatik uygulama.** İncele, gerekiyorsa yedek al, sonra elle uygula veya bir migration'a
dönüştür. Şüphedeysen önce bir kopya üzerinde dene.

> Baseline'dan önce **veritabanı yedeği al**:
> `docker compose exec postgres pg_dump -U ticket ticketdb > yedek.sql`

---

## Yerel araçlarla bağlanma

DBeaver, RedisInsight gibi araçlarla bağlanmak için Postgres/Redis'i **yalnızca
`127.0.0.1`'e** açan override'ı kullan:

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d
```

| Servis | Adres |
|---|---|
| Postgres | `127.0.0.1:5432` |
| Redis | `127.0.0.1:6379` |
| Backend | `127.0.0.1:4000` |

PgAdmin'i tercih edersen:

```bash
docker compose --profile tools up -d pgadmin   # http://localhost:5050
```

> ⚠️ `docker-compose.local.yml`'i **production'da kullanma** — veritabanını host ağına açar.

---

## Sorun giderme

**Backend açılır açılmaz kapanıyor, log'da `Invalid environment variables`**
Zod doğrulaması başarısız. Log hangi değişkenin sorunlu olduğunu yazar. En sık sebep:
`CREDENTIALS_ENC_KEY` eksik veya 64 karakter değil, ya da `JWT_SECRET` 32 karakterden kısa.

**`CREDENTIALS_ENC_KEY 64 karakterlik hex olmalı`**
`openssl rand -hex 32` ile üret. Tırnak veya boşluk kalmadığından emin ol.

**Şifre kasasında `Invalid key length` / şifre çözülemiyor**
Açılışta geçersiz anahtar reddedildiği için (tam 64 hex zorlanır) bu hata pratikte
kayıtların **farklı bir anahtarla** şifrelenmiş olduğunu gösterir: `CREDENTIALS_ENC_KEY`
değiştirilmiş/kaybolmuş demektir. Eski anahtar kaybolduysa o kayıtlar kurtarılamaz;
`npm run db:rotate-credentials-key` anahtar döndürmeye yarar (eski anahtar gerekir).

**`P3005 The database schema is not empty`**
[Mevcut veritabanını baseline'leme](#mevcut-veritabanını-baselineleme) bölümüne bak.

**Backend Redis'e bağlanamıyor**
`REDIS_PASSWORD` ile `REDIS_URL` içindeki şifre farklı. Aynı olmalı. Aynı kontrolü
`DB_PASSWORD` / `DATABASE_URL` için de yap.

**Tarayıcıda CORS hatası**
`APP_URL`, siteye eriştiğin FQDN'i içermiyor. Virgülle ayırarak ekle ve backend'i yeniden
başlat.

**Panelde canlı güncelleme (SSE) gelmiyor**
NPM proxy host'unda **Websockets Support: ON** olmalı. Araya giren başka bir proxy varsa
response buffering'i kapatmalı.

**Frontend açılıyor ama API 502**
Backend healthcheck'i geçemiyor. `docker compose logs backend` ile bak — genelde migration
veya env hatası.

**Dosya yükleme 413 hatası**
Yükleme `MAX_FILE_SIZE`'ı (varsayılan 25 MB) veya nginx `client_max_body_size`'ı
(`frontend/nginx.conf`, 25M) aşıyor. İkisini birlikte artır.
