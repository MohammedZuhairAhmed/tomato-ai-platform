# One Dockerfile for all services:  docker build -f infra/Dockerfile --build-arg APP=gateway .
# Debian slim and not Alpine, because the Kafka client and argon2 ship ready-made binaries for glibc,
# on Intel and on ARM.
FROM node:22-bookworm-slim AS base
ENV TURBO_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1
RUN npm install -g pnpm@10.28.0
WORKDIR /repo

# Dependencies change less often than code, so they get their own layer.
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc package.json ./
RUN pnpm fetch
COPY . .
RUN pnpm install --frozen-lockfile --offline || pnpm install --frozen-lockfile

# Migrations, Kafka topics and seed data. Runs once per start and exits.
FROM deps AS tools
CMD ["sh", "-c", "pnpm db:migrate && pnpm topics && pnpm db:seed"]

FROM deps AS build
ARG APP
RUN pnpm --filter "@tomato/$APP" run build && pnpm --filter "@tomato/$APP" deploy --prod --legacy /out

FROM node:22-bookworm-slim AS app
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out .
RUN mkdir -p /var/spool/tomato && chown node:node /var/spool/tomato
USER node
CMD ["node", "dist/index.js"]

FROM deps AS build-admin
RUN pnpm --filter @tomato/admin run build

# Next.js makes its own small folder with everything the server needs.
FROM node:22-bookworm-slim AS admin
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build-admin /repo/apps/admin/.next/standalone .
USER node
CMD ["node", "apps/admin/server.js"]
