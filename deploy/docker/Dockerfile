FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
COPY scripts ./scripts
COPY src ./src

RUN npm ci && npm run build

FROM node:22-alpine
WORKDIR /app

COPY package.json ./
COPY --from=builder /app/dist ./dist

ENV NODE_ENV=production \
    CORK_RELAY_HOST=0.0.0.0 \
    CORK_RELAY_PORT=4180 \
    CORK_RELAY_DATA=/data

VOLUME ["/data"]
EXPOSE 4180

CMD ["node", "dist/cli.js", "relay", "--host", "0.0.0.0", "--port", "4180", "--data", "/data"]
