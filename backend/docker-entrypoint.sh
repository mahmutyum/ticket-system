#!/bin/sh
# Backend root olarak DEĞİL, `node` kullanıcısıyla çalışır. Root yalnızca tek
# bir hazırlık için kullanılır: uploads volume'u önceki sürümlerde root
# sahipliğinde oluşmuştur ve node yazamaz. Devir bir kez yapılır ve bir işaret
# dosyasıyla kaydedilir — büyük volume'larda her açılışta `chown -R` çalışmasın.
set -eu

if [ "$(id -u)" = "0" ]; then
  dir="${UPLOAD_DIR:-/app/uploads}"
  mkdir -p "$dir"
  if [ ! -f "$dir/.owner-node" ]; then
    chown -R node:node "$dir"
    su-exec node touch "$dir/.owner-node"
  fi
  exec su-exec node "$@"
fi

exec "$@"
