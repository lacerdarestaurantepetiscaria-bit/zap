# ---------- build stage ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app

# Install with dev dependencies so the TypeScript/Vite build can run.
COPY package*.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json vite.config.ts eslint.config.js ./
COPY src ./src
COPY drizzle ./drizzle
COPY scripts ./scripts

RUN npm run build

# Drop dev dependencies from the tree we will copy forward.
RUN npm prune --omit=dev

# ---------- runtime stage ----------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Run as a non-root user.
RUN useradd --create-home --shell /usr/sbin/nologin odin

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/drizzle ./drizzle
COPY --from=build /app/scripts ./scripts
COPY package*.json ./

# Writable location for the embedded database when DATABASE_URL is not set.
RUN mkdir -p /app/data && chown -R odin:odin /app/data
USER odin

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Migrations run at boot (see src/server/main.ts), so no init container is needed.
CMD ["node", "dist/server/main.js"]
