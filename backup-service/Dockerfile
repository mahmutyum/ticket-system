# Yedekleme servisi (v1.2) — backend imajını pg_dump/rclone/age ile şişirmeden
# ayrı, küçük bir konteyner. Node 24 (backend ile aynı), araçlar Alpine paketleri.
#
# pg araçları (pg_dump/pg_restore/psql) resmi postgres:16 imajından kopyalanır:
# sunucuyla (postgres:16) aynı ana sürümde kalmaları restore provası için gerekli
# (PG17 pg_dump çıktısı 16'da hata veren SET transaction_timeout içerir), ama
# güncel Alpine'da postgresql16-client paketi yok. Eskiden taban imaj bu yüzden
# alpine3.22'ye sabitliydi; o dal artık yeni Node sürümü almıyor ve imaj
# düzeltilmiş açıklarla kalıyordu (v1.4 Grype taraması).
FROM postgres:16-alpine AS pgclient

# rclone ve age Go ikilileridir; Alpine paketleri, Go'nun güvenlik sürümlerinden sonra
# yeniden derlenene kadar açık bir standart kütüphaneyle kalır (v1.4 Grype taraması).
# rclone resmi imajından alınır, age güncel Go ile kaynaktan derlenir (modül özetleri
# Go checksum veritabanıyla doğrulanır). Sürümler sabittir; Dependabot FROM satırlarını izler.
# rclone sürümü yükseltilince .grype.yaml içindeki geçici x/net istisnasını kaldır.
FROM rclone/rclone:1.76.1 AS rclone

FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS age
ARG TARGETOS TARGETARCH
WORKDIR /src
RUN go mod init agebuild \
 && go get filippo.io/age/cmd/age@v1.4.0 filippo.io/age/cmd/age-keygen@v1.4.0 \
 && go get golang.org/x/crypto@latest golang.org/x/sys@latest golang.org/x/term@latest \
 && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags "-s -w" -o /out/ filippo.io/age/cmd/age filippo.io/age/cmd/age-keygen

FROM node:24-alpine

# rclone        : tüm uzak yedek hedefleri (S3/GDrive/FTPS/SFTP/WebDAV/SMB)
# age           : uzak hedefe yükleme öncesi zorunlu arşiv şifrelemesi
# su-exec       : entrypoint hazırlıktan sonra root yetkisini düşürür
# krb5/ldap/lz4/zstd/libedit : kopyalanan libpq ve pg araçlarının çalışma zamanı kütüphaneleri
RUN apk upgrade --no-cache \
 && apk add --no-cache su-exec ca-certificates krb5-libs libldap lz4-libs zstd-libs libedit

COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=age /out/age /out/age-keygen /usr/local/bin/
COPY --from=pgclient /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /usr/local/bin/
COPY --from=pgclient /usr/local/lib/libpq.so.5 /usr/local/lib/libpq.so.5
# Derlemede doğrula: eksik bir paylaşımlı kütüphane ilk yedekte değil burada patlasın.
RUN pg_dump --version && pg_restore --version && psql --version \
 && rclone version && age --version

WORKDIR /app
# Lockfile (v1.3.2'den beri) ile deterministik kurulum.
COPY package.json package-lock.json* ./
# npm yalnızca kurulum için gerekir; işçi `node worker.mjs` ile çalışır. Kurulumdan
# sonra kaldırılır — npm'in gömülü bağımlılıkları imajın saldırı yüzeyine girmesin.
RUN npm ci --omit=dev --ignore-scripts \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
COPY lib.mjs worker.mjs entrypoint.sh ./

# İşçi `node` kullanıcısıyla çalışır (entrypoint volume sahipliğini düzeltip
# su-exec ile düşer). Root bir işçi, rclone/pg araçlarındaki olası bir açığı
# konteynerin tamamına yayardı.
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["node", "worker.mjs"]
