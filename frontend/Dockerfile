FROM node:26-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
# --include=dev: Coolify build env'inde NODE_ENV=production set olduğunda dev deps (tsc, vite) atlanmasın
RUN npm ci --include=dev

COPY . .
RUN npm run build

FROM nginx:1.30-alpine

COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
# Gerçek istemci IP'si için güvenilen proxy listesi (REAL_IP_FROM) açılışta yazılır.
COPY 15-real-ip.sh /docker-entrypoint.d/15-real-ip.sh

# nginx ana süreci de root değil `nginx` kullanıcısıyla çalışır (port 1111
# ayrıcalıksız). pid /tmp'ye taşınır; açılış betiğinin yazdığı conf.d ve geçici
# dizinler nginx'e devredilir.
RUN apk upgrade --no-cache \
 && sed -i -e '/^user /d' -e 's,^pid .*,pid /tmp/nginx.pid;,' /etc/nginx/nginx.conf \
 && touch /etc/nginx/conf.d/00-real-ip.conf \
 && chown -R nginx:nginx /var/cache/nginx /etc/nginx/conf.d
USER nginx

EXPOSE 1111

# CMD resmi imajın entrypoint'i üzerinden çalışır (/docker-entrypoint.d/ betikleri dahil).
CMD ["nginx", "-g", "daemon off;"]
