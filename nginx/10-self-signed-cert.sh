#!/bin/sh
# TLS sertifikası yoksa İLK AÇILIŞTA bu kuruluma özgü self-signed çift üretir.
#
# Eskiden çift `docker build` sırasında üretilip public GHCR imajına
# gömülüyordu: imajı kullanan HER kurulum aynı özel anahtarı paylaşıyordu ve
# imajı çeken herkes anahtarı çıkarıp trafiği (parolalar, refresh cookie'leri,
# kasa reveal'leri) çözebiliyordu (MITM). Anahtar artık imajda yoktur.
#
# Gerçek sertifika için /etc/nginx/ssl'e cert.pem + key.pem bağlayın
# (ör. `./nginx/ssl:/etc/nginx/ssl:ro`); dosyalar varsa bu betik dokunmaz.
set -eu

SSL_DIR=/etc/nginx/ssl
CERT="$SSL_DIR/cert.pem"
KEY="$SSL_DIR/key.pem"

if [ -s "$CERT" ] && [ -s "$KEY" ]; then
  exit 0
fi

if ! mkdir -p "$SSL_DIR" 2>/dev/null || [ ! -w "$SSL_DIR" ]; then
  echo "[ssl] $SSL_DIR yazılamıyor ve cert.pem/key.pem yok — sertifika bağlayın" >&2
  exit 1
fi

CN="${TLS_SELF_SIGNED_CN:-localhost}"
echo "[ssl] Sertifika bulunamadı; bu kuruluma özgü self-signed sertifika üretiliyor (CN=$CN)"
umask 077
openssl req -x509 -nodes -days 825 \
  -subj "/CN=$CN" \
  -addext "subjectAltName=DNS:$CN" \
  -newkey rsa:2048 \
  -keyout "$KEY" \
  -out "$CERT" 2>/dev/null
chmod 600 "$KEY"
chmod 644 "$CERT"
