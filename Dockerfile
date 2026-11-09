# syntax=docker/dockerfile:1
FROM node:20-alpine AS base
WORKDIR /app

# Install production dependencies only, in a separate cached layer.
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund

# Copy application source.
COPY . .

# Run as a non-root user inside the container.
RUN addgroup -S hotspot && adduser -S hotspot -G hotspot
USER hotspot

ENV NODE_ENV=production
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "require('http').get('http://127.0.0.1:4000/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "server.js"]
