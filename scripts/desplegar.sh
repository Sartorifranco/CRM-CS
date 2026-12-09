#!/usr/bin/env bash
# Actualiza Kora en el servidor. Se corre EN el servidor, desde la carpeta con la versión nueva:
#
#   bash /root/crm-new/scripts/desplegar.sh
#
# Orden: pruebas → compilar → backup → cambiar de versión → esperar que responda. Hasta el backup
# inclusive no toca lo que está andando: si algo falla antes, los clientes no se enteran.
# SIN_PRUEBAS=1 saltea las pruebas (solo si ya se corrieron en otra máquina con este mismo código).

set -euo pipefail

NEW_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIVE_DIR="${LIVE_DIR:-/root/crm}"
export BACKUP_DIR="${BACKUP_DIR:-/root/kora-backups}"
export RETENTION_DAYS="${RETENTION_DAYS:-14}"
OLD_DIR="${LIVE_DIR}-anterior-$(date +%Y%m%d-%H%M%S)"

if [ "$NEW_DIR" = "$LIVE_DIR" ]; then
  echo "Esta carpeta ya es la versión en uso. Copiá la versión nueva a /root/crm-new y corré desde ahí." >&2
  exit 1
fi
if [ ! -f "$LIVE_DIR/.env" ]; then
  echo "No encuentro $LIVE_DIR/.env" >&2
  exit 1
fi

cd "$NEW_DIR"
cp "$LIVE_DIR/.env" .env

if [ "${SIN_PRUEBAS:-}" != "1" ]; then
  echo "== 1/4 Pruebas"
  docker compose -f docker-compose.test.yml build
  if ! docker compose -f docker-compose.test.yml run --rm tests; then
    docker compose -f docker-compose.test.yml down
    echo "Las pruebas fallaron: no se cambió nada." >&2
    exit 1
  fi
  docker compose -f docker-compose.test.yml down
fi

echo "== 2/4 Compilando la versión nueva"
for name in backend frontend storefront; do
  if docker image inspect "crm-$name:local" > /dev/null 2>&1; then
    docker tag "crm-$name:local" "crm-$name:anterior"
  fi
done
docker compose build

echo "== 3/4 Backup"
# Con el script nuevo pero sobre lo que está corriendo (mismo proyecto de Compose).
bash scripts/backup-postgres.sh

echo "== 4/4 Cambiando de versión"
mv "$LIVE_DIR" "$OLD_DIR"
mv "$NEW_DIR" "$LIVE_DIR"
cd "$LIVE_DIR"

if docker compose up -d --wait --wait-timeout 180; then
  docker image prune -f > /dev/null
  echo "Listo: la versión nueva está andando. La anterior quedó en $OLD_DIR."
else
  docker compose ps
  docker compose logs --tail 40 backend-api
  cat >&2 <<EOF

La versión nueva no levantó bien. Para volver a la anterior:
  mv $LIVE_DIR ${LIVE_DIR}-fallida && mv $OLD_DIR $LIVE_DIR && cd $LIVE_DIR
  for n in backend frontend storefront; do docker tag crm-\$n:anterior crm-\$n:local; done
  docker compose up -d
El backup de antes del cambio está en $BACKUP_DIR.
EOF
  exit 1
fi
