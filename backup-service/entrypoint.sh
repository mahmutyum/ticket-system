#!/bin/sh
# Yedek işçisi root olarak DEĞİL, `node` kullanıcısıyla çalışır. Bu betik
# yalnızca root gerektiren iki hazırlığı yapıp yetkiyi düşürür:
#  1. /backups volume'u önceki sürümlerde root sahipliğinde oluşmuş olabilir —
#     node'a devredilir.
#  2. Ana makinedeki .env çoğunlukla 600 ve başka bir uid'ye aittir; node
#     okuyamaz. Ortam anlık görüntüsü için node'a ait 600 bir kopya hazırlanır
#     (env_file değişiklikleri zaten konteyner yeniden başlatmayı gerektirir).
set -eu

if [ "$(id -u)" = "0" ]; then
  mkdir -p /backups
  chown -R node:node /backups 2>/dev/null || true
  if [ -f "${BACKUP_ENV_FILE:-/src/.env}" ]; then
    mkdir -p /run/backup-env
    cp "${BACKUP_ENV_FILE:-/src/.env}" /run/backup-env/.env
    chown -R node:node /run/backup-env
    chmod 700 /run/backup-env
    chmod 600 /run/backup-env/.env
    export BACKUP_ENV_FILE=/run/backup-env/.env
  fi
  exec su-exec node "$@"
fi

exec "$@"
