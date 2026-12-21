FROM nginx:1.31-alpine

RUN rm /etc/nginx/conf.d/default.conf

COPY nginx.conf /etc/nginx/nginx.conf
COPY conf.d/ /etc/nginx/conf.d/

# TLS anahtarı İMAJA GÖMÜLMEZ (public imajda herkesin elinde olurdu). Sertifika
# yoksa açılışta /docker-entrypoint.d/ betiği kuruluma özgü bir self-signed
# çift üretir; gerçek sertifika /etc/nginx/ssl'e bağlanarak verilir.
RUN apk upgrade --no-cache && apk add --no-cache openssl && mkdir -p /etc/nginx/ssl
COPY 10-self-signed-cert.sh /docker-entrypoint.d/10-self-signed-cert.sh

EXPOSE 80 443
