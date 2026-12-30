FROM node:26-alpine AS base
# git reads and downloads repositories; Prisma needs openssl.
RUN apk add --no-cache git openssl
WORKDIR /app

FROM base AS dependencies
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci && npx prisma generate

# Brings the database up to date, then exits. Needs the Prisma command, which the server itself does not.
FROM dependencies AS migrate
USER node
CMD ["npx", "prisma", "db", "push", "--skip-generate"]

FROM dependencies AS production-dependencies
RUN npm prune --omit=dev

FROM base AS server
ENV NODE_ENV=production
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY prisma ./prisma
COPY src ./src
# Downloaded repositories and the sample project live here.
RUN mkdir scratch prepared && chown node:node scratch prepared
USER node
# Node keeps the compiled modules, and the sample project is read now, so that a slow server starts and answers sooner.
ENV NODE_COMPILE_CACHE=/app/prepared/compiled
RUN node src/services/prepareSample.js
VOLUME /app/scratch
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT || 4000}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/server.js"]
