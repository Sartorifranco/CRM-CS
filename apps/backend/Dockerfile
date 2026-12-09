# Debian, no Alpine: whatsapp-web.js usa Puppeteer/Chromium y en Alpine
# las dependencias nativas de Chromium suelen fallar.
FROM node:20-bookworm-slim AS build

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true \
    DATABASE_URL=postgresql://user:password@localhost:5432/crm?schema=public

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci && npx prisma generate

COPY tsconfig.json tsconfig.scripts.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npx tsc -p tsconfig.scripts.json

FROM node:20-bookworm-slim AS prod-deps

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true \
    DATABASE_URL=postgresql://user:password@localhost:5432/crm?schema=public

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY prisma ./prisma

# El CLI de Prisma es devDependency; migrate deploy lo necesita en runtime.
RUN npm ci --omit=dev \
    && PRISMA_VERSION="$(node -p "require('./package-lock.json').packages['node_modules/prisma'].version")" \
    && npm install --no-save --omit=dev "prisma@${PRISMA_VERSION}" \
    && npx prisma generate \
    && rm -rf /root/.npm /root/.cache

FROM node:20-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    APP_ROLE=api

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        fonts-liberation \
        libasound2 \
        libatk-bridge2.0-0 \
        libatk1.0-0 \
        libcups2 \
        libdbus-1-3 \
        libdrm2 \
        libgbm1 \
        libgtk-3-0 \
        libnspr4 \
        libnss3 \
        libxcomposite1 \
        libxdamage1 \
        libxfixes3 \
        libxkbcommon0 \
        libxrandr2 \
        xdg-utils \
        chromium \
        openssl \
    && rm -rf /var/lib/apt/lists/* \
    && if [ ! -x /usr/bin/chromium ] && [ -x /usr/bin/chromium-browser ]; then \
         ln -s /usr/bin/chromium-browser /usr/bin/chromium; \
       fi \
    && chromium --version

WORKDIR /app

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-scripts/scripts/create-superadmin.js ./scripts/create-superadmin.js
COPY --from=build /app/dist-scripts/src/db/prisma.js ./src/db/prisma.js
COPY --from=build /app/prisma ./prisma
COPY docker-entrypoint.sh /app/docker-entrypoint.sh

RUN sed -i 's/\r$//' /app/docker-entrypoint.sh \
    && chmod +x /app/docker-entrypoint.sh \
    && mkdir -p /app/whatsapp-sessions

EXPOSE 3000

ENTRYPOINT ["/app/docker-entrypoint.sh"]
