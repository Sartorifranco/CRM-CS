#!/usr/bin/env bash
# Backup diario para el deploy de una sola VM (ver docs/DEPLOY_ORACLE.md, sección 8).
# Uso: ./scripts/backup-postgres.sh (pensado para correr por cron en la VM, no localmente).
#
# Guarda la base y las imágenes de las tiendas, y borra las copias de más de RETENTION_DAYS días.
# La sesión de WhatsApp no se copia: si se pierde, se vuelve a escanear el QR.
#
# Copia fuera del servidor (opcional): configurar rclone y definir BACKUP_REMOTE, por ejemplo
#   BACKUP_REMOTE=gdrive:kora-backups ./scripts/backup-postgres.sh
# También hay que guardar aparte una copia del .env: sin SECRETS_KEY, las claves cifradas del
# backup no se pueden leer.

set -euo pipefail

COMPOSE_PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$COMPOSE_PROJECT_DIR/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
BACKUP_REMOTE="${BACKUP_REMOTE:-}"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"

cd "$COMPOSE_PROJECT_DIR"
mkdir -p "$BACKUP_DIR"

# Lee las credenciales del mismo .env que usa docker compose.
set -a
source "$COMPOSE_PROJECT_DIR/.env"
set +a

DB_FILE="$BACKUP_DIR/crm-${TIMESTAMP}.sql.gz"
MEDIA_FILE="$BACKUP_DIR/media-${TIMESTAMP}.tar.gz"

# Se escribe con otro nombre y se renombra al final: un corte a mitad no deja un backup
# incompleto que parezca bueno.
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB" | gzip > "$DB_FILE.parcial"
mv "$DB_FILE.parcial" "$DB_FILE"
echo "Base guardada en $DB_FILE"

# La base ya está a salvo: si falla la copia de imágenes, se avisa pero se sigue.
if docker compose exec -T backend-api tar -C /app/data -czf - media > "$MEDIA_FILE.parcial"; then
  mv "$MEDIA_FILE.parcial" "$MEDIA_FILE"
  echo "Imágenes guardadas en $MEDIA_FILE"
else
  rm -f "$MEDIA_FILE.parcial"
  MEDIA_FILE=""
  echo "AVISO: no se pudieron copiar las imágenes de las tiendas" >&2
fi

if [ -n "$BACKUP_REMOTE" ]; then
  rclone copy "$DB_FILE" "$BACKUP_REMOTE"
  if [ -n "$MEDIA_FILE" ]; then
    rclone copy "$MEDIA_FILE" "$BACKUP_REMOTE"
  fi
  echo "Copia enviada a $BACKUP_REMOTE"
fi

find "$BACKUP_DIR" \( -name 'crm-*.sql.gz' -o -name 'media-*.tar.gz' \) -mtime "+${RETENTION_DAYS}" -delete
