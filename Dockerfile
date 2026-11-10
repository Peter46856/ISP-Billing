# syntax=docker/dockerfile:1
FROM node:20-alpine AS base
WORKDIR /app
ENV NODE_ENV=production

# Non-root runtime user. Created before copying files so --chown works
# without an extra layer.
RUN addgroup -S hotspot && adduser -S hotspot -G hotspot

# Install production dependencies in a cached layer. .dockerignore excludes
# the host node_modules, so native modules such as bcrypt are always resolved
# for Alpine/Linux rather than being overwritten by a Windows/macOS copy.
COPY package.json package-lock.json* ./
RUN apk add --no-cache postgresql-client \
    && npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Backup output directory, pre-owned by the runtime user. A named volume
# mounted here inherits this ownership when first created.
RUN mkdir -p /app/backups && chown hotspot:hotspot /app/backups

# Copy only the runtime tree. Never use `COPY . .`: it would bake .env and
# other local state into the image and overwrite the Linux node_modules above.
COPY --chown=hotspot:hotspot server.js ./
COPY --chown=hotspot:hotspot config ./config
COPY --chown=hotspot:hotspot controllers ./controllers
COPY --chown=hotspot:hotspot db ./db
COPY --chown=hotspot:hotspot middleware ./middleware
COPY --chown=hotspot:hotspot public ./public
COPY --chown=hotspot:hotspot routes ./routes
COPY --chown=hotspot:hotspot scripts ./scripts
COPY --chown=hotspot:hotspot services ./services
COPY --chown=hotspot:hotspot utils ./utils
COPY --chown=hotspot:hotspot workers ./workers

USER hotspot
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "require('http').get('http://127.0.0.1:4000/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "server.js"]
