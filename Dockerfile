# Praice: gateway (web UI + API), merchants and agent services in one container.
# Node 24 runs the TypeScript sources directly. Persistent data lives in /app/data (mount a volume there).
FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
COPY services ./services
COPY scripts ./scripts

RUN mkdir -p /app/data
VOLUME ["/app/data"]

# gateway, merchants, agent
EXPOSE 4000 4100 4300

# Secrets and URLs come from the environment (Coolify), never from the image.
CMD ["node", "--disable-warning=ExperimentalWarning", "scripts/dev.ts", "gateway", "merchants", "agent"]
