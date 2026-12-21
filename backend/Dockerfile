FROM node:26-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
# --include=dev: Coolify build env'inde NODE_ENV=production set olduğunda dev deps (typescript, prisma) atlanmasın.
# --ignore-scripts: postinstall `prisma generate` şema henüz kopyalanmadan çalışmasın (aşağıda açıkça çalıştırılır).
RUN npm ci --include=dev --ignore-scripts

# Prisma 7: CLI bağlantıyı prisma.config.ts'ten okur — generate ve migrate deploy için zorunlu.
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN npx prisma generate

COPY tsconfig.json ./
COPY src ./src
RUN npx tsc

FROM node:26-alpine

WORKDIR /app

COPY --from=builder /app/package.json /app/package-lock.json* ./
# --ignore-scripts: runtime'da generate gereksiz — üretilmiş istemci dist ile gelir.
# Şema motoru (migrate deploy'un ikili dosyası) ise @prisma/engines'in postinstall'ı
# ile iner; betikler kapalı olduğundan yalnızca o paket için açıkça çalıştırılır.
# İmajda bulunması ZORUNLU: süreç `node` kullanıcısıyla çalışır ve root'a ait
# node_modules'a açılışta indiremez (konteyner "Can't write to @prisma/engines"
# ile hiç başlamazdı).
RUN npm ci --omit=dev --ignore-scripts \
 && npm rebuild @prisma/engines \
 && ls node_modules/@prisma/engines/schema-engine-* >/dev/null

# Prisma 7: node_modules/.prisma artık yok — istemci dist/generated altında,
# migrate deploy ise prisma.config.ts'i okur.
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./

# Süreç root değil `node` kullanıcısıyla çalışır (bkz. docker-entrypoint.sh):
# uygulamada bir kod yürütme açığı konteynerde root, yazılabilir /app ve
# imaj dosyaları demek olmasın. Uygulama dosyaları root'a ait ve salt okunur
# kalır; node yalnızca uploads'a yazar.
# apk upgrade: taban imaj yayınlandıktan sonra çıkan Alpine güvenlik düzeltmeleri
# (CI'daki Grype kapısı düzeltmesi yayınlanmış yüksek/kritik açıkta durur).
RUN apk upgrade --no-cache \
 && apk add --no-cache su-exec \
 && mkdir -p /app/uploads && chown node:node /app/uploads
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

EXPOSE 4000

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]
