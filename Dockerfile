# Allotr hosted service image (Fly.io, single machine): MCP + sign-in + panel, budget relay, facilitator, sample API.
# No TypeScript build step (Node strips types itself); only the panel (Vite) is built.
# Manifests are copied before the sources, so a code-only change reuses the cached `npm ci` layers.
# Base image: the node:26 line (the project's .node-version); bump deliberately.

# ── stage 1: dependencies + panel build ──
FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/agent/package.json apps/agent/package.json
COPY apps/budget-service/package.json apps/budget-service/package.json
COPY apps/facilitator/package.json apps/facilitator/package.json
COPY apps/mcp/package.json apps/mcp/package.json
COPY apps/sell-proxy/package.json apps/sell-proxy/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/site/package.json apps/site/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/client/package.json packages/client/package.json
COPY packages/delegation/package.json packages/delegation/package.json
COPY packages/facilitator/package.json packages/facilitator/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/spend-controller/package.json packages/spend-controller/package.json
COPY packages/svm/package.json packages/svm/package.json
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run panel:build

# ── stage 2: runtime image (no dev dependencies) ──
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/agent/package.json apps/agent/package.json
COPY apps/budget-service/package.json apps/budget-service/package.json
COPY apps/facilitator/package.json apps/facilitator/package.json
COPY apps/mcp/package.json apps/mcp/package.json
COPY apps/sell-proxy/package.json apps/sell-proxy/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/site/package.json apps/site/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/client/package.json packages/client/package.json
COPY packages/delegation/package.json packages/delegation/package.json
COPY packages/facilitator/package.json packages/facilitator/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/spend-controller/package.json packages/spend-controller/package.json
COPY packages/svm/package.json packages/svm/package.json
# Only the services start-stack runs (and the workspace packages they use): not the site, panel or agent dependencies.
RUN npm ci --omit=dev --no-audit --no-fund \
      -w apps/mcp -w apps/facilitator -w apps/budget-service -w apps/server -w apps/sell-proxy --include-workspace-root \
 && npm cache clean --force
COPY . .
COPY --from=build /app/apps/web/dist-panel ./apps/web/dist-panel
# Persistent data (SQLite, backups) on the Fly volume: /data
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4041
CMD ["node", "scripts/start-stack.ts"]
