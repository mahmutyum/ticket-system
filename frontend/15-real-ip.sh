#!/bin/sh
# Gerçek istemci IP'si — güven sınırı BU nginx'tir.
#
# Backend'e giden X-Forwarded-For artık istemcinin gönderdiğine EKLENMEZ, bu
# nginx'in belirlediği tek adresle DEĞİŞTİRİLİR ($remote_addr). $remote_addr
# yalnızca REAL_IP_FROM'da listelenen proxy'lerden (ör. Nginx Proxy Manager)
# gelen isteklerde X-Forwarded-For'dan alınır; doğrudan bağlanan bir istemci
# (NPM'i atlayıp FRONTEND_PORT'a giden) başlık uydurarak IP seçemez. Eskiden
# `$proxy_add_x_forwarded_for` sahte girdiyi koruyordu ve TRUST_PROXY=2 ile
# login dahil tüm rate-limit'ler her istekte yeni kova alınarak aşılabiliyordu.
#
# REAL_IP_FROM: virgülle ayrılmış IP/CIDR (NPM/Coolify proxy'sinin adresi).
# Boşsa X-Forwarded-For hiç kullanılmaz (herkes proxy'nin IP'sinden görünür).
set -eu

OUT=/etc/nginx/conf.d/00-real-ip.conf
: > "$OUT"
[ -z "${REAL_IP_FROM:-}" ] && exit 0

for entry in $(echo "$REAL_IP_FROM" | tr ',' ' '); do
  if ! echo "$entry" | grep -Eq '^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$'; then
    echo "[real-ip] Geçersiz REAL_IP_FROM girdisi: $entry" >&2
    exit 1
  fi
  echo "set_real_ip_from $entry;" >> "$OUT"
done
echo "real_ip_header X-Forwarded-For;" >> "$OUT"
echo "real_ip_recursive on;" >> "$OUT"
