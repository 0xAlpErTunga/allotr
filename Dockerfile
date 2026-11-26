# Allotr barındırılan servis imajı (Fly.io, tek makine): MCP + giriş + panel, bütçe relay'i, facilitator, örnek API.
# TypeScript derleme adımı yok (Node türleri kendisi ayıklar); sadece panel (Vite) derlenir.

# ── 1. aşama: bağımlılıklar + panel derlemesi ──
FROM node:26-slim AS build
WORKDIR /app
COPY . .
RUN npm ci --no-audit --no-fund \
 && npm run panel:build

# ── 2. aşama: çalışma imajı (geliştirme bağımlılıkları yok) ──
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY . .
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/apps/web/dist-panel ./apps/web/dist-panel
# Kalıcı veri (SQLite, yedekler) Fly volume'unda: /data
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4041
CMD ["node", "scripts/start-stack.ts"]
