# Yedekleme servisi (v1.2) — backend imajını pg_dump/rclone/age ile şişirmeden
# ayrı, küçük bir konteyner. Node 24 (backend ile aynı), araçlar Alpine paketleri.
# Alpine sürümü SABİT: node:24-alpine 3.25'e geçtiğinde postgresql16-client
# paketi kalktı ve imaj derlenemez oldu. pg araçlarının sunucuyla (postgres:16)
# aynı ana sürümde kalması restore provası için gerekli (PG17 pg_dump çıktısı
# 16'da hata veren SET transaction_timeout içerir).
FROM node:24-alpine3.22

# pg_dump/psql  : database.dump üretimi + restore provası (istemci sürümü
#                 postgres16 olmalı — sunucu 16 ile eşleşir, sürüm uyarısı çıkmasın)
# rclone        : tüm uzak yedek hedefleri (S3/GDrive/FTPS/SFTP/WebDAV/SMB)
# age           : uzak hedefe yükleme öncesi zorunlu arşiv şifrelemesi
# su-exec       : entrypoint hazırlıktan sonra root yetkisini düşürür
RUN apk add --no-cache postgresql16-client rclone age su-exec

WORKDIR /app
# Lockfile (v1.3.2'den beri) ile deterministik kurulum.
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts
COPY lib.mjs worker.mjs entrypoint.sh ./

# İşçi `node` kullanıcısıyla çalışır (entrypoint volume sahipliğini düzeltip
# su-exec ile düşer). Root bir işçi, rclone/pg araçlarındaki olası bir açığı
# konteynerin tamamına yayardı.
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["node", "worker.mjs"]
