#!/bin/sh
set -eu

mkdir -p /app/whatsapp-sessions

case "${APP_ROLE}" in
  api)
    npx prisma migrate deploy
    exec node dist/index.js
    ;;
  worker-whatsapp)
    exec node dist/workers/whatsapp.worker.js
    ;;
  worker-email)
    exec node dist/workers/email.worker.js
    ;;
  worker-ai)
    exec node dist/workers/ai-reply.worker.js
    ;;
  *)
    echo "APP_ROLE inválido: ${APP_ROLE}" >&2
    echo "Valores: api, worker-whatsapp, worker-email, worker-ai" >&2
    exit 1
    ;;
esac
