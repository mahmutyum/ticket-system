# Mimari

[🇬🇧 English](architecture.md) · 🇹🇷 **Türkçe**

Teknik genel bakış. Kurulum için [installation.tr.md](installation.tr.md), kullanım için
[usage.tr.md](usage.tr.md).

---

## Genel yapı

```
İnternet/VPN → NPM (SSL + FQDN) → frontend:1111 ─┬─ /                        → SPA (nginx)
                                                  ├─ /api/*                   → backend:4000
                                                  └─ /attachments, /branding  → backend:4000
                                                        │
                                          ┌─────────────┴─────────────┐
                                          │                           │
                                    postgres:5432               redis:6379
                                    (Prisma)                    (cache, kuyruk,
                                                                 refresh token)
                                          ↑
                    backup servisi (opsiyonel `--profile backup`):
                    pg_dump + uploads arşivi + rclone hedefleri
                    + restore provası — tetik: `backup` kuyruğu
```

Host'a yalnızca `frontend` açılır. `backend`, `postgres` ve `redis` dahili `app-network`
üzerinde kalır.

**API prefix:** Frontend `/api/*` çağırır → nginx prefix'i **soyar** → backend ham yolu
görür (`/auth/staff/login`). `/docs` içindeki yollar backend'in gördüğü ham yollardır.

---

## Depo yapısı

```
ticket-system/
├── docker-compose.yml          # Production
├── docker-compose.dev.yml      # Dev override (hot reload, NODE_ENV=development)
├── docker-compose.local.yml    # DB/Redis'i 127.0.0.1'e açar (yerel araçlar için)
├── nginx/                      # Opsiyonel dahili proxy (--profile proxy)
├── backend/
│   ├── prisma/
│   │   ├── schema.prisma       # 44 model
│   │   ├── migrations/         # Versiyonlanmış migration'lar
│   │   └── seed.ts             # Demo veri
│   └── src/
│       ├── app.ts              # Fastify instance, plugin ve route registration
│       ├── server.ts           # Entry point, worker'lar, periyodik işler
│       ├── config/             # Zod env validation, sabitler
│       ├── plugins/            # prisma, redis, auth
│       ├── modules/<ad>/       # <ad>.routes.ts — her modül kendi dosyasında
│       ├── services/           # email, sms, sse, storage, mail/ (gelen kutusu), sso/, webhooks/, metrics, ticket-intake, sla-context
│       ├── jobs/               # BullMQ queue + worker'lar
│       ├── middleware/         # audit log
│       └── utils/              # crypto, staff-scope, ticket-number, sla, business-hours, ticket-lifecycle, net-guard, trust-proxy, csv-parse
└── frontend/
    └── src/
        ├── api/client.ts       # Axios + JWT interceptor + auto-refresh
        ├── stores/auth.store.ts
        ├── hooks/useSSE.ts
        ├── components/
        └── pages/{public,staff}/
```

---

## Backend

**Stack:** Fastify 5, TypeScript (ESM), Prisma 7 (driver adapter `@prisma/adapter-pg`), Zod 4, BullMQ 6, nodemailer.

### Başlangıç sırası

`server.ts`:
1. `buildApp()` → Fastify instance (`app.ts`).
2. Eski düz metin public erişim token'larını şifreler (v1.4 geçişi; idempotent, dinleme
   başlamadan önce).
3. `0.0.0.0:${PORT}` üzerinde dinler.
4. Ticket sayacını ısıtır (`utils/ticket-number.ts`).
5. Görev ve sistem (SLA, otomatik kapatma, birleştirme, anket) e-posta şablonlarını
   idempotent olarak ekler.
6. Sözlükleri belleğe yükler (v1.3) ve zamanlanmış görevleri kayıt defterinden BullMQ'ya
   senkronlar (v1.2). Worker'lar side-effect import ile başlar (`email`, `sms`,
   `sla-check` (+auto-close), `mail-fetch`, `webhook`).

Container'da bundan önce `prisma migrate deploy` çalışır (bkz. `backend/Dockerfile` CMD).

### `app.ts` sırası

`trustProxy` (`TRUST_PROXY`: hop sayısı + her hop iç ağ adresi olmalı, ya da IP/CIDR
listesi — `utils/trust-proxy.ts`) → CORS (`config.APP_ORIGINS`) → helmet (CSP dahil) →
cookie (`JWT_SECRET` ile imzalı) → multipart → prisma/redis plugin'leri → rate limit
(global 100/dk; sayaçlar v1.4'ten itibaren Redis'te — replikalar arasında paylaşılır,
yeniden başlatmada sıfırlanmaz) → auth plugin'i → ek/logo route'ları (`/attachments/:id`,
`/branding/:companyId/:file` — static servis yok; bkz. `app.ts` notu) → **swagger `/docs`** →
`/health` → modül route'ları → global error handler (Türkçe; production'da 500 detaylarını
gizler).

**CSP hakkında:** Backend'in CSP'si yalnızca kendi yanıtlarını etkiler. SPA'yı frontend
container'ındaki nginx servis ettiği için arayüzün asıl politikası `frontend/nginx.conf`
içindedir (`script-src 'self'`, unsafe-inline/eval yok — Vite build'i inline script
üretmez). Backend'de politika Swagger UI'ın çalışabileceği en sıkı hâldir; asıl kazanç
`/attachments` ucunun yanıt başına verdiği `default-src 'none'; sandbox`'tır.

### Modüller

| Prefix | Sorumluluk |
|---|---|
| `/auth` | Staff JWT login/refresh/logout (login 5/dk), kurtarma kodlu MFA kurulumu, yeniden kimlik doğrulama (`/auth/staff/step-up`) (v1.4) |
| `/companies` | Şirket CRUD, branding (`/branding/by-host`), şirket SMTP, logo |
| `/locations` `/categories` `/custom-fields` | Şirkete bağlı tanımlar; kategoriler hiyerarşik + sıralanabilir |
| `/tickets` | CRUD, bulk, arama, ek dosya; `/notes` aynı prefix'te (public + internal) |
| `/public` | Token ile ticket görüntüleme, yanıt, ek dosya, tracking |
| `/staff` | Personel CRUD + şirket kapsamı atama |
| `/dashboard` | İstatistik, SLA, my-tickets |
| `/onsite-support` | Randevu CRUD + takvim |
| `/notifications` | Bildirim listesi, retry, stats |
| `/events` | SSE — staff, ticket, stats |
| `/templates` | E-posta / SMS şablonları, hazır yanıtlar — yalnızca `admin` yazabilir (v1.4) |
| `/reports` | Ticket, personel performansı, kategori, SLA trendi, CSV export |
| `/tasks` | Görev CRUD + yorumlar |
| `/credentials` | Şifre kasası — `admin` + `it_manager` (şirket kapsamlı; global kayıtlar yalnızca admin); görüntüleme step-up ister (v1.4) |
| `/companies/:id/sla`, `/holidays` | Şirket SLA ayarları, mesai takvimi, tatiller, otomatik kapatma, anket |
| `/companies/:id/mailbox` | Gelen posta kutusu (IMAP / M365 / Gmail OAuth) — yalnızca admin |
| `/tickets/:id/merge` `/parent` `/watchers` `/asset` | Birleştirme, üst/alt, izleyiciler (CC), varlık bağı |
| `/auth/sso` | OIDC / SAML / LDAP girişleri; `/auth/sso/admin/*` sağlayıcı yönetimi |
| `/webhooks` | Giden webhook + Teams/Slack — yalnızca admin |
| `/kb`, `/public/kb` | Bilgi bankası (personel CRUD, public arama/okuma/geri bildirim) |
| `/assets` | Varlık envanteri + CSV içe aktarma |
| `/scheduled-jobs` | Zamanlanmış görevler — kayıt defteri, cron/aktiflik, çalışma geçmişi (v1.2) |
| `services/lookups.ts` | Sözlük önbekesi — sınıf tabanlı davranış sorguları (v1.3) |
| `/backups` | Yedek hedefleri — rclone tanımı (şifreli, write-only), bağlantı testi (v1.2) |
| `/lookups` | Sözlükler — personel görünümü + public aktif girdiler; admin ekle/güncelle/birleştir (v1.3) |
| `/public/my-tickets` | Taleplerim — e-posta doğrulamalı birleşik liste (v1.3) |
| `/audit-logs` | Denetim kaydı — liste/filtre, CSV export, zincir doğrulama — yalnızca admin (v1.4) |
| `/metrics` | Prometheus (yalnızca `METRICS_TOKEN` ile) |

### API sözleşmesi

Tüm yanıtlar: `{ success: boolean, data?: T, error?: string }`

Girdi ve yanıt sözleşmeleri route `schema:` alanında Zod ile tanımlanır
(`fastify-type-provider-zod`): doğrulama Fastify sınırında yapılır, yanıt şemadan geçmeyen
alanları dışarı sızdırmaz ve `/docs` (OpenAPI) aynı şemalardan üretilir.

---

## Auth

**Staff — çift token:**

- **Access token:** 15 dk. Yalnızca `Authorization: Bearer` header'ı ile kabul edilir
  (cookie fallback yok — CSRF yüzeyi açmamak için).
- **Refresh token:** 7 gün, httpOnly cookie. Ayrıca Redis'te `refresh:<staffId>:<sid>` altında
  tutulur ve yenilemede **karşılaştırılır** — bu sayede çıkış sunucu tarafında gerçekten
  iptal eder. Her yenilemede döndürülür; döndürülen token yalnızca 30 saniye (eşzamanlı
  sekmeler) kabul edilir. Sonra kullanılması çalınma sayılır: oturum tamamen kapatılır ve
  `refresh_token_reuse` denetime yazılır. Oturumun girişten itibaren **30 günlük mutlak
  ömrü** vardır; rotasyon bunu uzatmaz.

Frontend access token'ı **bellekte** tutar (Zustand `partialize` yalnızca `user`'ı
kalıcılaştırır). Açılışta `initializeAuth()` refresh cookie'sinden oturumu geri kurar.
Axios interceptor 401'de bir kez otomatik yeniler (`_retry` guard), başarısızsa
`/staff/login`'e yönlendirir.

**SSO (personel):** OIDC, SAML 2.0, LDAP/AD (`services/sso/`). Kimlik → personel eşlemesi,
grup → rol/şirket senkronu ve JIT kuralları `services/sso/resolve.ts`'tedir. Tarayıcı
akışları refresh cookie'sini set edip `/staff/login?sso=ok`'a döner; frontend oturumu
refresh ile alır (access token URL'e yazılmaz). Yerel parola girişi `system_settings.auth`
ile kapatılabilir; admin'ler acil durum için yerel girişi korur. Mevcut bir hesap, sağlayıcı
e-postayı doğrulanmış bildiriyorsa **ve** hesap `admin` değilse ve MFA'sı kapalıysa otomatik
bağlanır; aksi hâlde tek seferlik admin onayı gerekir (v1.4).

**İkinci faktör ve yeniden doğrulama (v1.4):** TOTP hesap bazında isteğe bağlıdır; 10 tek
kullanımlık kurtarma kodu yalnızca özet olarak saklanır. Admin MFA'yı **rol bazında** zorunlu
kılabilir; denetim sunucudadır — hesap kurana dek her kimlik doğrulamalı uç
`403 mfa_setup_required` döner. Hassas işlemler **taze** bir kimlik doğrulaması ister: kasada
şifre görüntülemek son 5 dakika içinde yapılmış bir giriş ya da step-up gerektirir
(`POST /auth/staff/step-up` — MFA'lı hesapta TOTP, MFA'sızda parola), kullanıcı başına
10 dakikada en fazla 30 görüntüleme. Giriş kilidi IP bazlıdır; üçüncü bir kişi hesabı herkes
için kilitleyemez.

**Public — şifresiz:** Talep eden e-posta verir; ticket bir nanoid `accessToken` alır.
Link'i olan erişir. v1.4'ten itibaren token **düz metin saklanmaz**: arama için SHA-256 özeti,
e-postalardaki bağlantıyı yeniden üretmek için AES-256-GCM şifreli kopya — sızan bir veritabanı
ya da yedek, `CREDENTIALS_ENC_KEY` olmadan çalışır bağlantı vermez.

**Decorator'lar** (`plugins/auth.ts`): `authenticate`, `authenticateOptional`,
`requireRole(...roles)`.

**Roller:** `admin`, `it_manager`, `it_staff`. Hiyerarşi yoktur — `requireRole` düz liste
kontrolü yapar, admin'e örtük geçiş hakkı tanımaz.

**Şirket kapsamı** (`utils/staff-scope.ts`) — çok şirketli izolasyonun tek dayanağı:

| Rol | `getStaffCompanyScope` döner |
|---|---|
| `admin` | `null` — kısıt yok |
| `it_manager`, `it_staff` | atandığı şirket id'leri (`StaffCompany` M:N) |
| atama yok | **boş dizi** — hiçbir şey görmez (fail-closed) |

Kapsam **JWT'de taşınmaz**, her istekte DB'den okunur — atama değişiklikleri anında etkili
olur, token yenilemeye gerek kalmaz.

Dört yardımcı vardır ve rol kontrolü bu dosyanın dışına **dağıtılmamalıdır**:

- `getStaffCompanyScope(prisma, staffId, role)` — kapsamı çözer.
- `companyWhereClause(scope)` — `where` fragment'i (`{}` veya `{ companyId: { in } }`).
- `isCompanyInScope(scope, companyId)` — tekil kontrol. **`companyId = null` ("global"
  kayıt) yalnızca admin'e açıktır** ve bu açıkça uygulanır; Postgres'in `IN` semantiğinin
  NULL'ları dışlamasına güvenilmez.
- `resolveCompanyFilter(scope, requested)` — istemciden gelen `companyId` filtresini
  kapsamla **kesiştirir**. Kapsam `where`'e yazılıp sonra parametreyle üzerine yazılırsa
  tek parametrelik yetki aşımı doğar (`?companyId=<başka-şirket>`); bu yüzden istemci
  filtresi daima buradan geçmelidir.

`Task`'ta `companyId` yoktur — kapsam `location → company` üzerinden iki adımda kurulur ve
`locationId` null olabilir; atanan/oluşturan erişimi ayrıca korunur ki kişi kendi
görevinden kilitlenmesin.

⚠️ **Şirket ataması (`PUT /staff/:id/companies`) yalnızca `admin`'dir.** Bu bir yetki
kararıdır: `it_manager`'a açılırsa kendine tüm şirketleri atayıp kapsamı anlamsız kılar.

---

## Veri modeli

44 model, 10 enum. Roller, bildirim ve entegrasyon durumu **Prisma enum'udur** — geçerli küme
veritabanı seviyesinde zorlanır. Eskiden enum olan listeler — ticket durumu, öncelik, görev
durumu, yerinde destek türü/durumu ve şirket türü — v1.3'ten itibaren panelden yönetilen
**sözlük tablolarında** yaşar (`/staff/dictionaries`). `StatusClass`
(`new / active / waiting / resolved / closed`) bilinçli olarak kodda kalır; davranış
sözleşmesidir: SLA duraklatma `waiting` sınıfına, otomatik kapatma `resolved` sınıfına,
eskalasyon sözlükteki `weight` değerine bağlıdır — panelden eklenen bir durum deploy olmadan
doğru davranır.

`config/constants.ts` kalan enum'lardan **türetilir**; elle liste tutulmaz. Etiket sözlükleri
`Record<Enum, string>` tipindedir, yani şemaya değer ekleyip etiket yazmayı unutursan `tsc`
hata verir. Zod şemaları kalan enum'lar için `z.nativeEnum(...)` ile bağlıdır; sözlük
anahtarları önbelleğe alınan AKTİF anahtar kümesine karşı doğrulanır (`zLookupKey`) ve bir
lint kuralı `src` içinde davranış amaçlı sözlük-anahtarı literal'lerini yasaklar.

`Notification.channel` bilinçli olarak `String`'dir (şablon slug'larıyla eşleşir, şablonlar
DB'den yönetilir).

**Çok şirketlilik:** `Company` → `Location`, `Category` (self-referencing hiyerarşi +
kategori bazlı SLA dakikaları + otomatik atama), `CustomField`, `CompanySmtp` (1:1),
`StaffCompany` (Staff ↔ Company M:N).

**Kişiler:** `User` (talep edenler, şifresiz) ve `Staff` (`passwordHash`, `role`, şifreli
MFA sırrı, kurtarma kodu özetleri ve SSO bağlantısı) ayrı modellerdir.

**Çekirdek:** `Ticket` — unique `ticketNumber`, `accessTokenHash` (unique, arama) +
`accessTokenEnc` (v1.4'ten itibaren public erişim), SLA
alanları; `status`/`companyId`/`assignedToId`/`createdByEmail`/`createdAt` üzerinde index.
Bağlı: `TicketCustomValue`, `TicketNote` (`isInternal`), `TicketHistory`, `Attachment`,
`OnsiteSupport`, `Notification`, `TicketWatcher` (CC / personel izleyici); ticket'ta
`parentId` (tek seviye), `mergedIntoId`, `assetId`, SLA duraklatma/uyarı alanları,
`statusChangedAt`, memnuniyet anketi alanları.

**v1.1 ile gelenler:** `CompanyHoliday`, `CompanyMailbox` + `InboundMessage`,
`IdentityProvider` + `SystemSetting`, `Webhook` + `WebhookDelivery`, `KbArticle`, `Asset`.
Şirket SLA/mesai/otomatik kapatma/anket ayarları `Company.slaSettings` JSON'undadır
(biçim: `utils/sla-settings.ts`).

**Sonradan gelenler:** `ScheduledJob`, `ScheduledJobRun`, `BackupTarget` (v1.2); altı
`*Dictionary` tablosu (v1.3; `services/lookups.ts` tarafından bellekte ve Redis'te
önbelleklenir); `AuditChainState` (v1.4).

**Şablonlar:** `TicketTemplate`, `CannedResponse`, `EmailTemplate`, `SmsTemplate`.

**Görevler:** `Task` → `TaskAssignee` (M:N), `TaskComment`.

**Diğer:** `AuditLog` — v1.4'ten itibaren `seq`, `prevHash` ve `hash` taşır: kurcalama kanıtı
zinciri (`services/audit-chain.ts`; zincir anahtarı `AuditChainState` içinde şifreli saklanır)
— ve `CredentialEntry` (`passwordEnc`, `notesEnc`).

Migration'lar `prisma/migrations/` altında versiyonlanır; açılışta `migrate deploy` çalışır.
`db push` kullanılmaz.

---

## Kuyruk ve arka plan işleri

**Zamanlanmış görevler (v1.2):** tüm periyodik işler (`jobs/scheduler.ts` JOB_REGISTRY:
sla-check, auto-close, mail-fetch, retention-check, backup, backup-verify) `ScheduledJob`
tablosundaki cron/saat dilimi/aktiflik tercihleriyle BullMQ scheduler'larına
`syncSchedules()` ile uygulanır. Her çalışma Redis tekil kilidi + `ScheduledJobRun`
kaydı ile sarılır; başarısızlıkta admin'lere e-posta gider. `backup` kuyruğunun işçisi
ayrı `backup` servisindedir (backend imajına pg_dump/rclone/age konmaz).

**BullMQ + Redis.** E-posta ve SMS gönderimi asenkron: **3 deneme, exponential backoff**.
Başarısız denemeler `Notification` tablosuna yazılır ve panelden retry edilebilir.

- `email.worker` — nodemailer. **Şirket bazlı SMTP:** şirketin `CompanySmtp` kaydı varsa
  onunla, yoksa global SMTP ile gönderir. Transporter'lar 10 dk cache'lenir.
- `sms.worker` — SMS gateway adapter'ı. Gateway tanımlı değilse devre dışı.
- `mail-fetch.worker` — her 2 dk; aktif şirket posta kutularını (`services/mail/`: IMAP,
  Microsoft Graph, Gmail API — üçü de ham MIME döndürür) okur, `jobs/mail-fetch.ts`
  eşleştirir. Yanıt ve yeni ticket, portalla aynı `services/ticket-intake.ts` yolundan
  geçer. İşlenen iletiler `inbound_messages`'ta (posta kutusu + Message-ID tekil) tutulur.
- `sla-check.worker` — her 5 dk; `jobs/sla-check.ts` turunu çalıştırır: ihlal öncesi uyarı
  (`sla*WarnAt`), ihlal kaydı (`sla*Met=false`) ve eskalasyon. Duraklatılmış
  (`slaPausedAt` dolu) ticket'lar atlanır. Son tarihler ticket açılışında şirketin mesai
  takvimine göre hesaplanır (`utils/business-hours.ts`); durum geçişlerinin SLA etkileri
  tek yerde, `utils/ticket-lifecycle.ts` planlayıcısındadır (tekil/toplu güncelleme ve
  public kullanıcı yanıtı aynı yoldan geçer). Aynı kuyrukta `auto-close` (15 dk):
  `jobs/auto-close.ts` — çözülmüş/yanıt bekleyen ticket'ların kapatılması ve hatırlatma.
- `webhook.worker` — `webhook_deliveries` kayıtlarını teslim eder (5 deneme, üstel bekleme,
  her teslimatta SSRF denetimi, yönlendirme izlenmez). Olaylar `services/webhooks/emit.ts`
  ile üretilir; üretim hata yutar, ticket işlemini bozmaz.

---

## Realtime — SSE

Tek yönlü Server-Sent Events. `hooks/useSSE.ts` exponential backoff ile yeniden bağlanır.

Kanallar: `/events/staff` (panel), `/events/ticket/:accessToken` (talep edenin durum sayfası),
`/events/stats`.

⚠️ Tarayıcının `EventSource` API'si özel header gönderemediği için staff kanalı kimliği
**query parametresinde** alır: JWT değil, `/events/ticket-grant` ile alınan 30 sn'lik tek
kullanımlık bilet (`?ticket=`). v1.4'ten itibaren bilet atomik harcanır (eşzamanlı ikinci bir
bağlantı aynı bileti yeniden kullanamaz), bağlantı sayısı istemci ve talep başına sınırlıdır
ve açık bir staff bağlantısının rolü ile aktiflik bayrağı yeniden denetlenir. Olaylar:
`ticket_created`, `ticket_updated`, `note_added`, `user_reply`, `sla_alert`.

**NPM kullanıyorsan proxy host'ta Websockets Support açık olmalı**, yoksa SSE çalışmaz.

---

## Frontend

**Stack:** React 19, Vite 8, TypeScript 5.9, TailwindCSS 4, TanStack Query 5, Zustand 5, axios,
recharts, lucide-react, react-hot-toast. Component kütüphanesi **yok** — elle yazılmış Tailwind.

**Durum yönetimi:** Sunucu durumu TanStack Query (`staleTime: 30s`, `retry: 1`). İstemci
durumu yalnızca auth için Zustand.

**Build-time env yok:** SPA hiç `import.meta.env` kullanmaz. Yalnızca dev'de vite proxy'si
`VITE_API_PROXY_TARGET`'ı okur. Yani **tek bir frontend imajı her ortamda çalışır**.

**Branding:** `BrandingProvider` açılışta `/companies/branding/by-host` çağırır; host'a göre
şirketin logosunu ve tema rengini uygular. `ThemeProvider` karanlık modu yönetir.

---

## Öne çıkan mimari kararlar

| Karar | Gerekçe |
|---|---|
| Public portalda şifre yok, nanoid `accessToken` link'i | Talep edenin hesap açması/şifre hatırlaması istenmiyor. Sistem iç ağda. |
| Şifre kasasında hash değil **AES-256-GCM** | Şifrelerin tekrar **görüntülenmesi** gerekiyor; hash geri döndürülemez. Anahtar yalnızca env'de. |
| Kasada yalnızca `password`/`notes` şifreli | `title`/`category`/`url`/`username` düz kalır ki arama yapılabilsin. |
| Özel alanlar ayrı tabloda (JSON değil) | Raporlama ve validation kolaylığı. |
| Modül başına tek `routes.ts` | Küçük yüzey, dolaşması kolay. Controller/service katmanı yok. |
| Frontend build-time env'siz | Tek imaj, her ortam. Konfigürasyon tamamen runtime/backend tarafında. |
| `trustProxy: TRUST_PROXY` (hop sayısı; her hop iç ağ/loopback veya IP/CIDR) | NPM/Coolify arkasında gerçek client IP ama spoof korumalı — zincirin tamamına güvenmek (`true`) rate limit'i tek `X-Forwarded-For` başlığıyla baypas ettirirdi. v1.4'ten itibaren güven sınırı frontend nginx'tir: `X-Forwarded-For`'ı `REAL_IP_FROM` ile çözdüğü adresle **DEĞİŞTİRİR** ve `TRUST_PROXY=1` her topolojide doğrudur ([installation.tr.md](installation.tr.md)). |
| Randevularda çakışma yok | Randevular personele atanmıyor; paralel randevu normal. |

---

## Kodlama kuralları

- Backend **ESM** (`"type": "module"`) — göreli import'larda **`.js` uzantısı zorunlu**
  (`./foo.js`, kaynak `.ts` olsa bile).
- Tüm input Zod ile doğrulanır.
- API yanıtı: `{ success, data?, error? }`.
- Türkçe hata mesajları ve UI label'ları.
- Rol sabitleri `config/constants.ts`'de; durum / öncelik / görev durumu anahtarları ve
  etiketleri sözlük tablolarından gelir (v1.3) — davranış amaçlı literal'ler `src` içinde bir
  lint kuralıyla yasaktır.
- Admin/staff CRUD işlemlerinde `createAuditLog()` çağrılır.
- Frontend: dosya başına bir component, veri çekme TanStack Query ile.
