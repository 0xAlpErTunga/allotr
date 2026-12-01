# Allotr hosted service image (Fly.io, single machine): MCP + sign-in + panel, budget relay, facilitator, sample API.
# No TypeScript build step (Node strips types itself); only the panel (Vite) is built.

# ── stage 1: dependencies + panel build ──
FROM node:26-slim AS build
WORKDIR /app
COPY . .
RUN npm ci --no-audit --no-fund \
 && npm run panel:build

# ── stage 2: runtime image (no dev dependencies) ──
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY . .
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/apps/web/dist-panel ./apps/web/dist-panel
# Persistent data (SQLite, backups) on the Fly volume: /data
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4041
CMD ["node", "scripts/start-stack.ts"]
