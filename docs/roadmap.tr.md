# Yol Haritası

[🇬🇧 English](roadmap.md) · 🇹🇷 **Türkçe**

Projenin güncel olgunluğu ve planlanan işler. Durum: 2026-12-21 (v1.4.0 yayında).

## Olgunluk özeti

| Alan | Durum |
|---|---|
| Özellik kapsamı | 🟢 Ticket yaşam döngüsü, SLA, raporlar, görevler, kasa, MFA |
| Güvenlik ve denetim | 🟢 Denetim kaydı ekranı + özet zinciri, rol bazlı MFA zorunluluğu, kasa step-up, özetlenmiş erişim belirteçleri (v1.4) |
| Çok dillilik | 🟢 TR/EN (arayüz + API mesajları + e-posta/SMS şablonları) |
| Kurulum / deploy | 🟢 Docker Compose, Coolify ve Nginx belgeli |
| Migration | 🟢 Versiyonlu; gerçek PostgreSQL üzerinde doğrulanabilir |
| Backend testleri | 🟢 586 birim/route/worker testi |
| Frontend testleri | 🟢 34 birim testi + 16 Playwright smoke/axe senaryosu |
| Entegrasyon | 🟢 90 test — gerçek PostgreSQL + Redis; sahte OIDC sağlayıcısı, imzalı SAML yanıtı ve yerel webhook alıcısıyla uçtan uca |
| API dokümantasyonu | 🟢 Kritik route'larda request/response sözleşmeleri (OpenAPI) |
| Kod kalitesi | 🟢 Backend + frontend lint temiz, tipli |
| SLA doğruluğu | 🟢 Duraklatma, mesai takvimi/tatiller, ihlal öncesi uyarı, eskalasyon (v1.1) |
| Kanallar ve entegrasyon | 🟢 E-postayla yanıt (IMAP/M365/Gmail), SSO (OIDC/SAML/LDAP), webhook + Teams/Slack (v1.1) |
| Gözlemlenebilirlik | 🟢 Prometheus `/metrics` + örnek alarm kuralları (v1.1) |
| Yedekleme | 🟢 Otomatik (backup profili): rclone uzak hedefler, age şifreleme, GFS, restore provası (v1.2) |
| Yönetilebilirlik | 🟢 Sözlükler panelden yönetilir; davranış durum SINIFINA bağlıdır (v1.3) |
| Container imajları | 🟢 GHCR çok mimarili (amd64/arm64) yayın hattı + git-cliff changelog (v1.3.2); açık taraması, SBOM, cosign imzası, sertleştirilmiş compose (v1.4) |

## Sürüm planı

| Sürüm | Tema |
|---|---|
| **v1.1** ✅ | SLA doğruluğu, talep yaşam döngüsü, kurumsal entegrasyon, ürün olgunluğu, gözlemlenebilirlik |
| **v1.2** ✅ | Otomatik yedekleme, merkezi zamanlanmış görev (cron) altyapısı, uzak yedek hedefleri |
| **v1.3** ✅ | DB'den yönetilen sözlükler (şirket türü, durum, öncelik…), "Taleplerim", S3 depolama |
| **v1.3.1** ✅ | Güvenlik/bakım: zod 4, Node 24 LTS, nginx 1.30, İngilizce öncelikli dokümantasyon |
| **v1.3.2** ✅ | Bağımlılık major'ları (Prisma 7, React 19, Vite 8, Tailwind 4, BullMQ 6…), GHCR imaj yayını, git-cliff changelog |
| **v1.4** ✅ | Güvenlik ve denetlenebilirlik: denetim kaydı ekranı + özet zinciri, MFA zorunluluğu + kurtarma kodları, kasa step-up, özetlenmiş erişim belirteçleri, Redis hız sınırı, tedarik zinciri + konteyner sertleştirmesi |

---

## v1.1 — ✅ tamamlandı

Aşağıdaki maddelerin tamamı uygulandı (ayrıntı: [CHANGELOG](../CHANGELOG.md)). Uygulamada
alınan ve plandan ayrılan kararlar:

- **SLA duraklatan durumlar:** `waiting_user_response`, `waiting_other_department`,
  `process_outside_it`, `on_hold` (`config/constants.ts`, v1.3'te durum sınıfına taşınacak).
  Şirket SLA ayarları, otomatik kapatma ve anket ayarı tek JSON'da (`companies.sla_settings`).
- **Otomatik kapatma varsayılanları:** çözüldü → 7 gün sonra kapat açık; yanıt bekleme
  hatırlatması/kapatması kapalı.
- **E-postayla yanıt:** hatalı işlenen ileti yeniden denenmez (kaydedilir, okundu işaretlenir);
  kapanmış talebe gelen yanıt önceki numaraya atıflı yeni talep olur.
- **SSO:** SAML'da IdP-initiated giriş desteklenmez (InResponseTo zorunlu); OIDC issuer
  production'da HTTPS olmalı. Rol eşlemesi tanımlıysa eşleşmeyen kullanıcı giremez.
- **İç ağ entegrasyonları:** `ALLOW_PRIVATE_INTEGRATION_HOSTS=true` ile kurum içi SMTP/IMAP/
  LDAP/OIDC/webhook hedeflerine izin verilir (loopback ve bulut metadata her durumda engelli).
- **Memnuniyet anketi:** e-postadaki yıldızlar yalnızca puanı önceden seçer, kayıt sayfada
  onayla yapılır (bağlantı tarayıcıları oy veremez).
- **Kapsam dışı bırakılan:** react-router 6 → 7 (orta önemli güvenlik bulgusu, büyük sürüm
  geçişi) ayrı bir işe bırakıldı.

### 1. SLA doğruluğu

Bugünkü `sla-check.worker.ts` yalnızca `slaResponseDue` / `slaResolveDue` ile şimdiki
zamanı karşılaştırır. Bu, raporlardaki SLA oranlarını yanıltıcı hâle getirir.

**1.1 Bekleme durumlarında SLA duraklatma**
- `waiting_user_response`, `waiting_other_department`, `on_hold` (ve kararlaştırılırsa
  `process_outside_it`) durumlarında SLA saati durur; aktif duruma dönüşte kalan süre
  kadar ileri kaydırılır.
- Ticket'a `slaPausedAt` ve toplam `slaPausedMinutes` alanları; duraklatma/devam
  `TicketHistory`'e yazılır.
- Hangi durumların SLA'yı durdurduğu `config/constants.ts`'de tek listede tanımlanır.
- Raporlarda "duraklatılmış süre" ayrı gösterilir.

**1.2 Mesai saatleri ve tatil takvimi**
- Şirket bazlı çalışma takvimi: gün/saat aralıkları + saat dilimi.
- Şirket bazlı resmî tatil / özel kapalı gün listesi (yıllık kopyalama kolaylığı).
- SLA bitiş zamanı yalnızca mesai içindeki dakikalar sayılarak hesaplanır; takvim
  tanımlı değilse bugünkü 7/24 davranışı korunur (geriye uyumlu).
- Öncelik bazında "7/24 SLA" istisnası (ör. `critical`).

**1.3 İhlal öncesi uyarı ve eskalasyon**
- Eşik tabanlı uyarı (varsayılan %80, şirket bazlı ayarlanabilir); her eşik ticket
  başına bir kez gönderilir.
- Atanmamış ticket'larda uyarı, şirket kapsamındaki `it_manager`'lara gider.
- İhlal sonrası eskalasyon: yöneticiye bildirim + opsiyonel öncelik yükseltme.
- Staff SSE kanalına SLA uyarı olayı (panelde anlık rozet).

**1.4 SLA bildirimlerinde i18n düzeltmesi**
- `slaType` değeri worker'da Türkçe sabit metin (`'Yanıt Süresi'`, `'Çözüm Süresi'`)
  olarak geçiliyor; `backend/src/i18n/labels.ts` üzerinden alıcının diline göre
  üretilmeli. Aynı tarama diğer worker değişkenleri için de yapılır.

### 2. Talep yaşam döngüsü

**2.1 Otomatik kapatma**
- `resolved` durumundaki ticket N gün (varsayılan 7) içinde yeniden açılmazsa `closed`.
- `waiting_user_response` durumunda N gün yanıt gelmezse önce hatırlatma, sonra kapatma.
- Süreler şirket bazlı; kapatma `TicketHistory`'e sistem aktörüyle yazılır ve
  talep sahibine çift dilli bildirim gider.

**2.2 E-posta ile yanıt (inbound)**
- Şirket bazlı IMAP (veya Microsoft 365 / Gmail OAuth) posta kutusu; BullMQ ile periyodik
  çekme.
- Gelen yanıt, konu/`In-Reply-To` başlığındaki ticket numarası + gönderen e-posta
  eşleşmesiyle public not olarak eklenir; alıntılanan önceki mesaj kırpılır.
- Ekler mevcut MIME allowlist + magic-byte doğrulamasından geçer.
- Eşleşmeyen e-postadan yeni ticket oluşturma (şirket bazlı opsiyonel).
- Döngü koruması: otomatik yanıtlar (`Auto-Submitted`, `X-Autoreply`) yok sayılır;
  gönderen başına rate limit.
- Posta kutusu kimlik bilgileri AES-256-GCM ile şifreli saklanır.

**2.3 Birleştirme, üst/alt ilişki ve izleyiciler**
- Ticket birleştirme: notlar/ekler hedef ticket'a taşınır, kaynak `closed` + yönlendirme.
- Üst/alt (parent/child) ilişki: yaygın arızada tek ana ticket, alt ticket'lar ana
  ticket çözülünce toplu kapatılabilir.
- CC / izleyici: talep sahibi dışında e-posta adresleri ve personel izleyiciler
  bildirim alır. Şirket kapsamı denetimi korunur.

### 3. Kurumsal entegrasyon

**3.1 Personel için SSO / dizin entegrasyonu**
- OIDC (Entra ID, Keycloak, Google Workspace) öncelikli; SAML 2.0 ikinci adım.
- LDAP/Active Directory ile bind tabanlı giriş ve grup → rol / şirket eşlemesi.
- İlk girişte personel kaydı oluşturma (JIT provisioning) opsiyonel; rol ve şirket
  ataması yine yalnızca admin onayıyla veya açık grup eşlemesiyle yapılır.
- Yerel parola girişi admin tarafından kapatılabilir (break-glass admin hesabı hariç).
- SSO ile giren hesaplarda MFA, IdP'ye devredilir.

**3.2 Webhook ve sohbet bildirimleri**
- Olay tabanlı giden webhook (ticket oluşturuldu/güncellendi/SLA ihlali); HMAC imzalı
  gövde, BullMQ ile retry.
- Microsoft Teams ve Slack kanal bildirimleri (incoming webhook).
- Hedef URL'ler için mevcut SSRF korumaları uygulanır; iç notlar dış kanallara gitmez.

### 4. Ürün olgunluğu

**4.1 Memnuniyet anketi (CSAT)**
- Kapanışta talep sahibine tek tıklık 1–5 puan + opsiyonel yorum (mevcut access token
  bağlantısı üzerinden, ayrı hesap yok).
- Raporlarda şirket / kategori / personel bazında CSAT ortalaması.

**4.2 Bilgi bankası**
- Şirket bazlı ve global makaleler (Markdown, çift dil), kategori ilişkisi.
- Public portalda arama; ticket sihirbazında seçilen kategoriye göre ilgili makale önerisi
  ("Bu çözdü mü?" ile talep açmadan çıkış metriği).
- Personel tarafında makaleyi hazır yanıt olarak ticket'a ekleme.

**4.3 Varlık (envanter) bağlantısı**
- Hafif varlık kaydı: tür, etiket/seri no, konum, zimmetli kişi e-postası.
- Ticket'a varlık bağlama; varlık bazında ticket geçmişi.
- Tam CMDB hedeflenmez; CSV içe aktarma yeterli başlangıçtır.

### 5. Gözlemlenebilirlik

- Prometheus uyumlu `/metrics` (yalnızca dahili ağ): HTTP gecikme/hata, BullMQ kuyruk
  derinliği ve başarısız iş sayısı, gönderilemeyen bildirimler, açık SLA ihlalleri,
  SSE bağlantı sayısı.
- `operations.tr.md`'deki alarm başlangıçları için örnek alert kuralları.

---

## v1.2 — ✅ tamamlandı

Aşağıdaki maddelerin tamamı uygulandı (ayrıntı: [CHANGELOG](../CHANGELOG.md)).
Uygulamada plandan ayrılan kararlar:

- **Görev hatası webhook'u bu sürümde e-posta ile sınırlı:** webhook olay modeli
  ticket merkezlidir; ticket'sız olay için ayrı tasarıma bırakıldı.
- **Yedekleme işçisi ayrı konteynerdedir** (`backup` compose profili): pg_dump/rclone/age
  araçları backend imajına konmaz; tetikleme `backup` kuyruğuyla gelir, çalışma kaydı
  işçi tarafından `scheduled_job_runs`'a yazılır.
- **Restore provası aynı Postgres örneğinde geçici veritabanıyla** yapılır
  (`restore_drill_*`) — docker socket gerektirmez.

Bugün yedekleme `scripts/backup.sh` ile **elle** alınır ve yalnızca yerel diske yazılır
(`database.dump` + `uploads.tar.gz` + `environment.snapshot` + `SHA256SUMS`). Zamanlama
host cron'una, uzak kopya operatöre bırakılmıştır. v1.2 bunu sistemin kendi yönettiği,
izlenebilir bir sürece dönüştürür.

### 1. Merkezi zamanlanmış görev (cron) altyapısı

Periyodik işler bugün dağınık: SLA kontrolü koda gömülü 5 dakikalık BullMQ işi,
retention kontrolü host cron'u. Hedef, tüm periyodik işleri tek yerden yönetmek.

- BullMQ repeatable job'ları üzerine **görev kayıt defteri**: her görevin anahtarı,
  cron ifadesi, saat dilimi, aktif/pasif durumu ve varsayılanı kodda tanımlanır;
  yönetici paneli yalnızca izin verilen alanları değiştirir.
- Kapsanan görevler: SLA kontrolü, otomatik kapatma (v1.1), inbound e-posta çekme (v1.1),
  retention **check**, yedekleme, yedek doğrulama / restore provası.
- `scheduled_job_runs` tablosu: başlangıç/bitiş, süre, sonuç, özet çıktı, hata.
- **Tekil çalışma kilidi** (Redis): aynı görev üst üste binmez; çoklu backend
  replikasında yalnızca biri çalıştırır.
- Admin paneli "Zamanlanmış Görevler" sayfası: son/sonraki çalışma, geçmiş, elle tetikleme,
  duraklatma. Cron ifadesi kaydedilmeden önce doğrulanır ve sonraki 5 çalışma zamanı
  önizlenir.
- Başarısız çalışmada yöneticilere bildirim (e-posta + v1.1 webhook/Teams/Slack).
- Retention **apply** bilinçli olarak otomatik zamanlanamaz; insan onayı ilkesi korunur.

### 2. Otomatik yedekleme

- Yedekleme, `pg_dump` + `tar` + aktarım araçlarını içeren ayrı bir **`backup` servisi**
  (compose'da opsiyonel profil) tarafından yürütülür; backend imajı şişirilmez.
  Tetikleme backend'deki zamanlayıcıdan kuyruk aracılığıyla gelir, sonuç
  `scheduled_job_runs`'a yazılır.
- İçerik bugünkü script ile aynı formattadır (restore uyumluluğu korunur):
  PostgreSQL özel format dump, uploads arşivi, ortam anlık görüntüsü, `SHA256SUMS`.
  S3-uyumlu depolama sürücüsü (v1.3) etkinse uploads arşivi yerine
  bucket versioning/replikasyonu kullanılabilir.
- Yedek türleri: tam yedek (varsayılan günlük); uploads için opsiyonel artımlı arşiv.
- **Şifreleme zorunlu (uzak hedeflerde):** arşiv, yüklenmeden önce `age` açık anahtarı
  (veya parola tabanlı AES-256) ile şifrelenir. `environment.snapshot` sır içerdiği
  için şifresiz uzak kopya reddedilir. Şifre çözme anahtarı sistemde tutulmaz.
- Sıkıştırma ve boyut raporu; boş/şüpheli küçük dump'ta çalışma başarısız sayılır.
- Yedekten önce disk alanı kontrolü.

### 3. Uzak yedek hedefleri

Aktarım katmanı **rclone** tabanlıdır; tek bir arayüzle çok sayıda hedef desteklenir.
Birden fazla hedef aynı anda tanımlanabilir (ör. yerel + S3 + Google Drive).

| Hedef | Kimlik doğrulama | Not |
|---|---|---|
| Yerel disk / bağlı volume | — | Varsayılan; NAS mount'ları dahil |
| S3-uyumlu (AWS S3, MinIO, Cloudflare R2, Backblaze B2, Wasabi) | Access key / secret, endpoint, bölge | Object Lock / versioning önerilir |
| Google Drive | OAuth (servis hesabı veya kullanıcı yetkilendirme) | Paylaşılan Drive klasörü desteklenir |
| FTP / FTPS | Kullanıcı / parola | Yalnızca FTPS önerilir; düz FTP uyarıyla |
| SFTP | Parola veya SSH anahtarı | Host key doğrulaması zorunlu |
| WebDAV (Nextcloud vb.) | Kullanıcı / uygulama parolası | |
| SMB / Windows paylaşımı | Kullanıcı / parola / domain | Kurum içi dosya sunucuları için |
| Azure Blob, OneDrive / SharePoint | Bağlantı dizesi / OAuth | İkinci aşama |

- Hedef tanımları admin panelinden yönetilir; kimlik bilgileri credential vault ile aynı
  şekilde AES-256-GCM şifreli saklanır, arayüzde maskeli gösterilir, değişiklikler
  audit log'a yazılır.
- "Bağlantıyı test et": küçük bir deneme dosyası yazıp okuyup siler.
- Yükleme sonrası uzak dosyanın boyut/sağlama toplamı doğrulanır.
- Bir hedefin başarısız olması diğerlerini durdurmaz; sonuç hedef bazında raporlanır.
- Hedef URL'leri için SSRF korumaları (iç ağ adresleri yalnızca açıkça izin verilirse).

### 4. Saklama politikası (retention)

- Hedef bazında GFS rotasyonu: son N günlük, N haftalık, N aylık yedek
  (varsayılan 7 / 4 / 6).
- Eski yedekler yalnızca yeni yedek **başarıyla doğrulandıktan sonra** silinir.
- Son başarılı yedek hiçbir koşulda silinmez.

### 5. Doğrulama ve geri yükleme

- Periyodik **restore provası**: son yedek geçici bir PostgreSQL konteynerine açılır,
  tablo/satır sayıları ve migration sürümü kontrol edilir, sonra ortam silinir.
- Admin panelinde yedek listesi (tüm hedeflerden), boyut, süre, doğrulama durumu.
- Uzak hedeften indirme + mevcut `restore.sh` akışıyla geri yükleme; restore web
  arayüzünden tetiklenmez (yıkıcı işlem, operatör onayıyla CLI'dan).
- `operations.tr.md` "26 saatten eski backup" alarmı `/metrics` üzerinden
  (`backup_last_success_timestamp`) otomatik izlenir.

### 6. Konfigürasyon (taslak)

```env
BACKUP_ENABLED=true
BACKUP_CRON=0 3 * * *
BACKUP_TZ=Europe/Istanbul
BACKUP_ENCRYPTION_RECIPIENT=age1...        # uzak hedefler için zorunlu
BACKUP_RETENTION_DAILY=7
BACKUP_RETENTION_WEEKLY=4
BACKUP_RETENTION_MONTHLY=6
BACKUP_VERIFY_CRON=0 5 * * 0               # haftalık restore provası
```

Env değerleri varsayılandır; panelden yapılan değişiklik veritabanında saklanır ve
önceliklidir. Hedef kimlik bilgileri env'e yazılmaz.

---

## v1.3 — ✅ tamamlandı (madde 3–4 v1.3.2'de GHCR ile teslim edildi)

### 1. DB'den yönetilen sözlükler (referans verileri)

Bugün şirket türü, ticket durumu, öncelik, görev durumu ve yerinde destek türü/durumu
**Prisma enum'u** olarak kodda sabit. Yeni bir değer eklemek migration + deploy + çeviri
dosyası güncellemesi gerektiriyor; etiket ve renkler backend `config/constants.ts`,
frontend `types/index.ts` ve `i18n/locales/*.json` arasında dağınık. Hedef: bu listelerin
admin panelinden **eklenip düzenlenebildiği** veritabanı tabloları olması.

**Kapsam**

| Sözlük | Bugün | v1.3 | Değere bağlı sistem davranışı |
|---|---|---|---|
| Şirket türü | `CompanyGroupType` enum | `company_types` tablosu | — (etiket, renk, sıra) |
| Ticket durumu | `TicketStatus` enum | `ticket_statuses` tablosu | **Durum sınıfı** (aşağıda) |
| Öncelik | `Priority` enum | `priorities` tablosu | Sıralama ağırlığı, varsayılan SLA dakikaları, 7/24 SLA bayrağı (v1.1) |
| Görev durumu | `TaskStatus` enum | `task_statuses` tablosu | Durum sınıfı: açık / aktif / tamamlandı / iptal |
| Yerinde destek türü | `OnsiteType` enum | `onsite_types` tablosu | Varsayılan süre, konum/oda gerekli mi |
| Yerinde destek durumu | `OnsiteStatus` enum | `onsite_statuses` tablosu | Durum sınıfı: planlı / aktif / tamamlandı / iptal |

**Bilinçli olarak kodda kalanlar**
- `StaffRole`: RBAC ve şirket kapsamı güvenlik kararlarına bağlı; panelden rol tanımlamak
  ayrı bir yetki modeli tasarımı gerektirir, bu sürümün kapsamı dışında.
- `CustomFieldType`: her tipin doğrulama ve render davranışı kodda.
- `NotificationType` / `NotificationStatus`: kuyruk ve worker iç durumu.

**Ortak sözlük modeli**
- Her kayıtta: değişmez `key` (slug), çift dil etiket (`labelTr`, `labelEn` veya çeviri
  tablosu — i18n kararıyla), renk, opsiyonel ikon, sıra, `isActive`, `isSystem`.
- `isSystem` kayıtlar (mevcut enum değerlerinin karşılıkları) silinemez, yalnızca etiket /
  renk / sıra düzenlenir ve gerekirse pasifleştirilir.
- Kullanımdaki bir kayıt silinmez; **pasifleştirilir** (yeni kayıtlarda seçilemez, eski
  kayıtlarda görünmeye devam eder) veya "başka bir değerle birleştir" ile taşınır.
- Opsiyonel şirket kapsamı: kayıt global veya belirli şirketlerde aktif. Global kayıt
  yönetimi yalnızca admin (mevcut "global kayıtlar yalnızca admin" kuralı).
- Tüm değişiklikler audit log'a yazılır.

**Durum sınıfı — davranış anahtara değil sınıfa bağlanır**

Kod bugün durumlara isimleriyle bakıyor (ör. SLA kontrolünde
`status: { notIn: ['resolved', 'closed'] }`; backend + frontend'de ~17 dosyada ~50 sabit
literal). Serbestçe eklenen bir durumun sistemi bozmaması için her durum sabit bir
**sınıfa** eşlenir ve kod yalnızca sınıfa bakar:

| Sınıf | Anlamı | Mevcut karşılıklar |
|---|---|---|
| `new` | Yeni, henüz ele alınmadı | `open` |
| `active` | Üzerinde çalışılıyor; SLA işler | `in_progress`, `topic_transferred` |
| `waiting` | Dış tarafa bağlı; **SLA durur** (v1.1) | `waiting_user_response`, `waiting_other_department`, `on_hold`, `process_outside_it` |
| `resolved` | Çözüldü; otomatik kapatma sayacı başlar (v1.1) | `resolved` |
| `closed` | Kapalı; public erişim süresi sayacı başlar | `closed` |

- v1.1'de `constants.ts`'e yazılacak "SLA'yı durduran durumlar" listesi bu sınıfa taşınır.
- Opsiyonel: izin verilen durum geçişleri (iş akışı) tanımı; tanımsızsa tüm geçişler serbest.
- Her sınıfta en az bir aktif durum bulunması zorunludur; varsayılan "yeni ticket" durumu
  seçilebilir.

**Geçiş (migration) planı**
1. Sözlük tablolarını oluştur, mevcut enum değerlerini **aynı key'lerle** `isSystem` olarak
   seed et (TR/EN etiketleri mevcut çeviri dosyalarından).
2. İlgili kolonları enum'dan sözlük tablosuna FK'ya çevir (veri dönüşümü key üzerinden,
   kayıpsız); `TicketHistory` eski/yeni değerleri key olarak saklamaya devam eder.
3. Koddaki sabit literal kontrolleri sınıf tabanlı sorgulara çevir; tarama için lint kuralı
   (sözlük key'lerinin string literal olarak kullanılmasını yasakla).
4. Zod doğrulaması `z.nativeEnum` yerine DB'den okunan, Redis'te önbelleklenen aktif key
   kümesine karşı yapılır; sözlük değişince önbellek geçersizlenir.
5. Frontend: tek `GET /lookups` uç noktası (TanStack Query, uzun `staleTime`);
   `types/index.ts` içindeki `STATUS_LABELS` / `STATUS_COLORS` / `PRIORITY_WEIGHT` vb. ve
   `i18n/locales/*.json` içindeki `enums.*` sözlükleri kaldırılır, `useEnumLabels`
   DB verisini okur.
6. Bildirim şablonları, raporlar ve CSV export etiketleri alıcının / isteğin diline göre
   DB'den alır (`backend/src/i18n/labels.ts`).
7. Admin paneli: "Sözlükler" sayfası — liste, sürükle-bırak sıralama, renk seçici, çift dil
   etiket, pasifleştir / birleştir.

**Kabul ölçütü:** yeni bir şirket türü, ticket durumu veya öncelik, kod değişikliği ve
deploy olmadan panelden eklenip TR/EN arayüzde, bildirimlerde ve raporlarda doğru
görünür; SLA ve otomatik kapatma davranışı durum sınıfına göre doğru çalışır.

### 2. "Taleplerim" — talep sahibi için birleşik takip

Bugün bir talebe erişim, o talebe özel bağlantı (veya ticket numarası + e-posta) ile
sağlanıyor; birden fazla talep açan kullanıcının hepsini tek yerde görmesi için bir
akış yok.

**Plan:** Kullanıcı e-postasını girer; gelen kutusuna gönderilen **kısa ömürlü doğrulama
bağlantısıyla** o e-postaya ait tüm taleplerini tek listede görür ve takip eder. Parola
yok — e-posta sahipliği doğrulanır. Mevcut altyapıyı (kısa ömürlü token, Redis, BullMQ
e-posta kuyruğu, rate limit) kullanır; yeni tablo gerektirmez. Yeni çift dilli
bildirim şablonu (`my_tickets_link`) ve bir public sayfa (`MyTicketsPage`) eklenir.

### 3. Container imajları — GHCR (✅ v1.3.2'de teslim edildi)

Release hattı (`.github/workflows/release.yml`) her `v*` etiket push'unda çalışır:
önce CI doğrulaması, sonra dört first-party imajın **GitHub Container Registry**'ye
çok mimarili (linux/amd64 + linux/arm64) yayını:

- `ghcr.io/mahmutyum/ticket-system-backend` · `…-frontend` · `…-backup` · `…-proxy`
- Etiketler: `:MAJOR.MINOR.PATCH`, `:MAJOR.MINOR`; kararlı semver sürümlerine `:latest`
  da eklenir (pre-release etiketlerine `:latest` YAZILMAZ).
- `docker-compose.hub.yml` kaynağı klonlamadan kurulum sağlar
  (`VERSION=1.3.2 docker compose -f docker-compose.hub.yml up -d`);
  `docker-compose.yml` yerel derlemeler için aynı `image:` adlarını taşır.
- v1.2 `backup` servisi ve nginx proxy aynı akışla yayınlanır.
- CI elle tetiklemede kalır (karar: `workflow_dispatch` + `workflow_call`); yalnızca
  release hattı etiket push'unda otomatik çalışır.

> **⏸ Docker Hub — süresiz ertelendi (2026-11-21):** birincil registry GHCR'dır
> (limitsiz, ücretsiz, aynı pull mekaniği). Ek olarak Docker Hub'a yayınlamanın **planlı
> bir tarihi/sürümü yoktur**; yalnızca somut kullanıcı talebi olursa yeniden
> değerlendirilir. Önceki araştırma geçerliliğini korur: Hub public repo'da ücretsizdir;
> pull limitleri yalnızca İNDİREN tarafı etkiler (kimliksiz ~10 pull/saat/IP).

### 4. Sürüm takibi ve otomatik changelog (✅ v1.3.2'de teslim edildi)

- SemVer git tag'leri + GitHub Releases; notlar Conventional Commits'ten
  **git-cliff** ile üretilir (`cliff.toml`, Keep a Changelog grupları).
- CHANGELOG.md: elle yazılan anlatımlı stil korunur; yeni sürüm bölümleri
  `scripts/release-changelog.sh vX.Y.Z` ile üretilir (yalnızca son etiketten sonraki
  commit'leri ekler, geçmişi korur) ve etiket öncesinde elle cılanır.
- İmaj etiketleri sürümle senkron (hatta git etiketinden türetilir).

### 5. S3-uyumlu depolama (AWS S3 / MinIO)

Ekler ve logolar bugün yerel diske yazılır (`UPLOAD_DIR`). Hedef: yükleme katmanını
**S3-uyumlu object storage** (AWS S3, MinIO, R2) arkasına almak — yatay ölçek, yedeklilik
ve konteyner-dışı kalıcılık için.

- `storage.service.ts` arkasına takılabilir depolama adaptörü (yerel disk | S3).
- Env ile seçim (`STORAGE_DRIVER=local|s3`, `S3_ENDPOINT`, `S3_BUCKET`, anahtarlar).
- İndirme yetkilendirmesi backend'de kalır (imzalı/proxy'li erişim); doğrudan public bucket yok.
- v1.2 yedekleme ile ilişki: S3 sürücüsü aktifse uploads yedeği bucket versioning /
  replikasyonuna devredilebilir; veritabanı yedeği yine v1.2 akışıyla alınır.

---

## v1.4 — ✅ yayınlandı (v1.4.0, 2026-12-21)

Tema: **güvenlik ve denetlenebilirlik.** v1.3.2 sonrası kod incelemesinde bulunan
eksikler kapatıldı; yeni özellik değil, mevcut korumaların tamamlanması. Ayrıntı ve
yükseltme notları: [CHANGELOG](../CHANGELOG.md).

### 1. Denetim kaydı görüntüleyici ve kurcalama kanıtı

Denetim kaydı v1.3.2'ye kadar yalnızca **yazılıyordu**: kasa görüntülemelerini ya da
başarısız girişleri görmek için veritabanına girmek gerekiyordu.

- `/staff/audit-log` (yalnızca `admin`): tür, işlem, yapan ve tarih filtresi; sayfalama;
  CSV dışa aktarma (formül enjeksiyonuna karşı kaçışlı, dışa aktarmanın kendisi de kayda yazılır).
- **Özet zinciri:** her kayıt bir önceki kaydın özetine HMAC-SHA256 ile bağlanır. Satır
  değiştirme ya da aradan silme "Zinciri doğrula" ile ortaya çıkar. Anahtar veritabanında
  `CREDENTIALS_ENC_KEY` ile şifreli tutulur.
- **Saklama süresi:** `AUDIT_RETENTION_DAYS` (varsayılan 0 = süresiz, en az 90). Budama
  yalnızca `db:retention:apply` ile, zincirin başından yapılır ve son silinen özet çapa
  olarak saklanır; zamanlanmış görev yalnızca sayıyı raporlar.

**Bilinen sınır:** zincir veritabanı içinde tutulur. Hem veritabanına hem şifreleme
anahtarına erişen biri zinciri baştan yeniden hesaplayabilir; sondan silinen kayıtlar da
zincirin kendisinden anlaşılamaz. İkisi için çözüm aynıdır: doğrulama çıktısındaki zincir
başını (`headSeq` + `headHash`) düzenli olarak sistem dışında saklamak
(bkz. [operations.tr.md](operations.tr.md)).

### 2. MFA zorunluluğu ve kurtarma kodları

- Admin, **rol bazında** MFA'yı zorunlu kılabilir (Personel → SSO / Dizin → "MFA zorunlu
  roller"). Zorunlu roldeki hesap MFA kurana dek yalnızca Hesabım sayfasına erişir;
  denetim sunucudadır (403 `mfa_setup_required`), arayüz yalnızca yönlendirir.
- OIDC/SAML ile girişte ikinci faktör kimlik sağlayıcıya devredilir (v1.1 kararı korunur).
- MFA etkinleştirilince **10 tek kullanımlık kurtarma kodu** üretilir, bir kez gösterilir,
  yalnızca özetleri saklanır. Girişte TOTP kodu yerine kullanılabilir; yenilenebilir.
- Admin, telefonunu ve kodlarını kaybeden personelin MFA'sını sıfırlayabilir (kendi
  hesabını değil); tüm oturumları kapanır.
- Kilitlenme koruması: admin, kendi oturumu MFA'yı karşılamıyorken `admin` rolünü zorunlu
  listeye ekleyemez. Zorunlu roldeki hesap MFA'yı kapatamaz.

### 3. Kasa için yeniden kimlik doğrulama (step-up)

- Şifre görüntülemek, son 5 dakika içinde yapılmış bir kimlik doğrulaması ister: yeni
  giriş ya da `POST /auth/staff/step-up` (MFA'lı hesapta TOTP, MFA'sızda parola).
  Açık bırakılmış bir oturum tek başına kasayı açmaz.
- Kullanıcı başına görüntüleme sınırı (10 dakikada 30); aşım denetim kaydına yazılır.

**Plandan ayrılan:** olağandışı görüntüleme hacminde yöneticilere bildirim **yapılmadı**
— yalnızca sınır ve denetim kaydı var. Yerel parolası ve TOTP'si olmayan SSO kullanıcısı
step-up için yeniden giriş yapar.

### 4. Public erişim belirteçleri düz metin saklanmıyor

- `tickets.access_token` yerine SHA-256 özeti (arama) + AES-256-GCM şifreli kopya
  (e-postalardaki bağlantıyı yeniden üretmek için). Veritabanı ya da yedek sızıntısı,
  şifreleme anahtarı olmadan çalışır talep bağlantıları vermez.
- Geçiş otomatiktir: migration özeti hesaplar, uygulama ilk açılışta şifreli kopyayı
  yazıp düz metni siler.
- Public SSE kanalı belirteç yerine talep kimliğiyle anahtarlanır.

### 5. Dağıtık hız sınırı

Hız sınırı sayaçları Redis'te tutulur: yeniden başlatmada sıfırlanmaz, birden fazla
backend kopyasında paylaşılır. Redis'e ulaşılamazsa istek reddedilmez (sayaç atlanır).

### 6. Tedarik zinciri ve konteyner sertleştirmesi

- Dependabot: npm (backend, frontend, backup-service), Dockerfile taban imajları ve
  compose imajları da izlenir; küçük güncellemeler gruplanır.
- Yayın kapısı: her imaj Grype ile taranır; **düzeltmesi yayınlanmış** yüksek/kritik açık
  yayını durdurur.
- Yayınlanan imajlar SBOM + derleme kanıtı taşır ve cosign ile anahtarsız imzalanır.
- Compose: `no-new-privileges`, `cap_drop: ALL` + servis başına ölçülmüş en küçük yetki
  kümesi, `pids_limit`. Frontend hiçbir yetki almaz.
- Yerleşik proxy'de HSTS; her iki nginx'te `Permissions-Policy`; `X-XSS-Protection` kaldırıldı.

**Plandan ayrılan:** tarayıcı olarak Trivy yerine Grype seçildi (aksiyonu daha etkin
bakılıyor). `read_only` kök dosya sistemi ve bellek sınırı
uygulanmadı: ilki giriş betiklerinin yeniden yazılmasını, ikincisi kuruluma özgü boyutlandırma ister.

---

## Sürekli operasyon

- Yedek almanın yanında geri yükleme tatbikatını da periyodik çalıştır (v1.2 ile otomatikleşir).
- Retention işini izle (`db:retention:check`) ve onaylı bakım penceresinde uygula.
- İnternete açık kurulumlarda erişim kontrolü ve `ENABLE_API_DOCS=false` zorunlu kabul et.

## v1.5 adayları (zamanlanmadı)

Hiçbiri zamanlanmadı. İlk grup v1.4 güvenlik incelemesinden kalanlar:

- **Yüklenen dosyalarda zararlı yazılım taraması:** opsiyonel ClamAV profili; bugün
  yalnızca MIME + magic-byte denetimi var.
- **KVKK/GDPR araçları:** talep sahibinin e-postasına göre veri dışa aktarma ve
  anonimleştirme; saklama politikası bugün yalnızca ekleri ve denetim kaydını kapsar.
- **Personel parola sıfırlama (e-posta ile):** bugün yalnızca admin sıfırlar.
- **API anahtarları:** entegrasyonlar için kapsamı sınırlı, iptal edilebilir belirteç.
- **WebAuthn / passkey** ikinci faktör olarak.
- **Yeni cihazdan giriş bildirimi** ve olağandışı kasa görüntüleme hacminde yönetici uyarısı.
- **Kasa anahtar sürümleme** (`kid`): kesintisiz, kademeli anahtar döndürme.
- **Public formda CAPTCHA / proof-of-work** (internete açık kurulumlar için, opsiyonel).
- **Denetim zinciri başının otomatik dış çapası** (ör. yedek hedefine yazma).
- **Konteynerlerde `read_only` kök dosya sistemi ve bellek sınırları.**
- **Otomasyon kuralları:** kategori/anahtar kelimeye göre otomatik atama, öncelik, etiket.
- **Ticket'sız webhook olayları** (v1.2'de ertelendi): görev hatası, yedek başarısızlığı.

v1.3.x sonrasında açık bırakılanlar:

- **Durum geçiş workflow'u** (v1.3 opsiyonel maddesi): şirket başına izinli geçiş
  tanımı; bugün tüm geçişler serbesttir.
- **Şirket kapsamlı sözlükler** (v1.3 opsiyonel maddesi): sözlük kayıtları bugün
  globaldir; şirket başına aktivasyon küçük bir model uzantısı ister.
- **DB destekli backend etiketleri**: `backend/src/i18n/labels.ts` hâlâ frontend ile
  elle hizalı (v1.3 sözlük tablolarından önce yazıldı); sözlük tablolarından okunması
  elle senkron noktasını kaldırır.
- **İkinci faz rclone hedefleri**: Azure Blob, OneDrive / SharePoint.
- **TypeScript 7** (native derleyici): typescript-eslint 7.1 dönemi compiler API'sini
  destekleyene kadar ertelendi; proje bu tarihe kadar 5.9.x'te kalır.

## Ürün tercihleri (bilinçli)

- Public portalda kalıcı kullanıcı hesabı / parola yoktur; erişim bağlantı tabanlıdır.
- Ayrı bir component kütüphanesi kullanılmaz; arayüz Tailwind ile proje içinde tutulur.
- Yerinde destek randevuları personele atanmaz; paralel randevu çakışma sayılmaz.
- Personel parolası en az 12 karakterdir.
- Yıkıcı işlemler (retention apply, restore) otomatik zamanlanmaz ve web arayüzünden
  tetiklenmez.

## Katkı standardı

Yeni route ve ekranlarda aynı tipli sözleşme, kapsam/RBAC ve regresyon testi standardını
koru. Güvenlik açığı bildirimi için [SECURITY.md](../SECURITY.md), katkı rehberi için
[CONTRIBUTING.md](../CONTRIBUTING.md).
