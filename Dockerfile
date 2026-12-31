# syntax=docker/dockerfile:1

FROM node:24.22.1-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@12.14.0 --activate

FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/countries/package.json packages/countries/package.json
RUN pnpm install --frozen-lockfile

FROM deps AS builder
WORKDIR /app
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ENV AMBIAL_STANDALONE=true
RUN pnpm build

FROM node:24.22.1-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 ambial

COPY --from=builder --chown=ambial:nodejs /app/apps/web/.next/standalone ./
COPY --from=builder --chown=ambial:nodejs /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=ambial:nodejs /app/apps/web/public ./apps/web/public
COPY --from=builder --chown=ambial:nodejs /app/apps/web/migrations ./apps/web/migrations
COPY --from=builder --chown=ambial:nodejs /app/apps/web/scripts/migrate.mjs ./apps/web/scripts/migrate.mjs
COPY --from=builder --chown=ambial:nodejs /app/apps/web/scripts/docker-entrypoint.mjs ./apps/web/scripts/docker-entrypoint.mjs

# Expose Next.js-traced `pg` from pnpm's virtual store so the standalone ESM
# entrypoint and migration runner can resolve `import { Pool } from "pg"`.
RUN test -d /app/node_modules/.pnpm/node_modules/pg \
  && ln -s .pnpm/node_modules/pg /app/node_modules/pg

USER ambial
RUN node -e "import('/app/apps/web/scripts/migrate.mjs').then(({ migrate }) => { if (typeof migrate !== 'function') process.exit(1); })"
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const port = process.env.PORT || 3000; fetch('http://127.0.0.1:' + port + '/').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/web/scripts/docker-entrypoint.mjs"]
